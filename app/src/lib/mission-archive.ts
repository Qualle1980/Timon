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

/** Ended statuses a person may bulk-archive; a running or queued mission is never among them. */
const FINISHED_STATUSES = new Set(['done', 'terminated', 'failed']);

/**
 * Ids of finished worker missions in a list (done / terminated / failed, not
 * running, and not a conversation with the main agent). When the main agent is
 * still unknown the list is empty so the action stays off — archiving those
 * chats would hide the conversation a project reopens on pick.
 */
export function finishedMissionIds<T extends { id: string; running: boolean; status: string; agent: string }>(
  missions: readonly T[],
  mainAgent: string | null,
): string[] {
  if (mainAgent == null) return [];
  const main = mainAgent.toLowerCase();
  return missions
    .filter((m) => !m.running && FINISHED_STATUSES.has(m.status) && m.agent.toLowerCase() !== main)
    .map((m) => m.id);
}

/** Archives each id with the per-account route; returns how many succeeded. */
export async function archiveMissions(ids: readonly string[]): Promise<{ ok: string[]; failed: string[] }> {
  const ok: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    if (await setMissionArchived(id, true)) ok.push(id);
    else failed.push(id);
  }
  return { ok, failed };
}

/** Restores each id (undo of a bulk archive). */
export async function restoreMissions(ids: readonly string[]): Promise<{ ok: string[]; failed: string[] }> {
  const ok: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    if (await setMissionArchived(id, false)) ok.push(id);
    else failed.push(id);
  }
  return { ok, failed };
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
