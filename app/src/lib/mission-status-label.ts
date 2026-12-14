import { t } from '@/lib/i18n';

/**
 * A mission status in the reader's language. The daemon stores the status as
 * an English word (`terminated`, `failed`, ...); a screen that printed it raw
 * read English in a German app. An unknown status stays as it is.
 */
const KNOWN = new Set(['running', 'done', 'terminated', 'failed', 'queued', 'backlog']);

export function missionStatusLabel(status: string): string {
  if (KNOWN.has(status)) return t(`missionsPage.status.${status}`);
  if (status === 'completed') return t('missionsPage.status.done');
  if (status === 'error' || status === 'killed') return t('missionsPage.status.failed');
  return status;
}
