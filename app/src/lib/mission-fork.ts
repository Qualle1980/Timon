'use client';

/**
 * Forking a conversation from the Missions widget. This daemon's fork route
 * requires the target agent, so the widget sends the source mission's agent
 * and the daemon names nothing on its own. The new mission starts from a
 * summary of the source, which the daemon writes first: the call lasts as
 * long as that summary.
 */

import type { MissionSummary } from '@/components/chat/chat-types';

/** Forks the mission onto `agent`; the new mission's id, or null on a refusal. */
export async function forkMission(id: string, agent: string): Promise<string | null> {
  try {
    const r = await fetch(`/api/ui/missions/${encodeURIComponent(id)}/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent }),
    });
    if (!r.ok) return null;
    const j = await r.json() as { missionId?: unknown };
    return typeof j.missionId === 'string' && j.missionId ? j.missionId : null;
  } catch {
    return null;
  }
}

/** What a row says of its source: its name, `hidden` when the viewer cannot see it, null for no fork. */
export function forkSourceOf(m: Pick<MissionSummary, 'forked_from' | 'forked_from_title'>): { id: string; title: string | null } | null {
  if (!m.forked_from) return null;
  const title = (m.forked_from_title ?? '').trim();
  return { id: m.forked_from, title: title || null };
}
