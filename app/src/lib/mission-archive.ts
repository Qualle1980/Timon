'use client';

/**
 * A person's own archive of missions: the daemon keeps it per account
 * (`POST /api/missions/:id/archive`, `/unarchive`) and leaves the archived
 * missions out of `GET /api/missions` unless `archived=only|include`.
 * Nothing else changes for the mission: its run, its memory and the search
 * the agents use stay as they are.
 */

import { dismissNotice, loadDismissedNotices, noticeDismissed } from '@/lib/notices';

/**
 * The "do not show this again" answer of the archive explanation, kept with
 * the account's closed notices (`user_prefs.dismissed_notices`): it follows
 * the account from one client to the next.
 */
const EXPLAINER_OWNER = '@timon/missions';
const EXPLAINER_ID = 'mission-archive-explainer';

/** Whether the account asked not to see the archive explanation again. */
export async function archiveExplainerSkipped(): Promise<boolean> {
  if (noticeDismissed(EXPLAINER_OWNER, EXPLAINER_ID) === null) await loadDismissedNotices();
  return noticeDismissed(EXPLAINER_OWNER, EXPLAINER_ID) === true;
}

export function skipArchiveExplainer(): void {
  dismissNotice(EXPLAINER_OWNER, EXPLAINER_ID);
}

/** Archives (`true`) or restores (`false`) a mission for the signed-in person; `false` when refused. */
export async function setMissionArchived(id: string, archived: boolean): Promise<boolean> {
  try {
    const r = await fetch(`/api/ui/missions/${encodeURIComponent(id)}/${archived ? 'archive' : 'unarchive'}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    return r.ok;
  } catch {
    return false;
  }
}

/**
 * The list the Archives view reads: same scope as the chat's own list (the
 * project's agents, else the agent alone), archived missions only.
 */
export function archivedMissionsQuery(scope: { project: string | null; agent: string }): string {
  const qs = new URLSearchParams({ limit: '300', archived: 'only' });
  if (scope.project) qs.set('project', scope.project);
  else qs.set('agent', scope.agent);
  return `/api/ui/missions?${qs}`;
}
