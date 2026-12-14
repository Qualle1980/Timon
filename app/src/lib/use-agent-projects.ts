'use client';

import { useEffect, useState } from 'react';
import { sharedGet } from '@/lib/shared-read';

/**
 * Each agent's project, read only while a project is chosen (`slug`): a
 * mission or a task follows its agent's project, and without a chosen
 * project every row is shown, so the list is not needed. Shared by the
 * cockpit cards of what waits on the person.
 */
export function useAgentProjects(slug: string | null): ReadonlyMap<string, string | null> {
  const [agentProjects, setAgentProjects] = useState<ReadonlyMap<string, string | null>>(new Map());

  useEffect(() => {
    if (!slug) return;
    let alive = true;
    void (async () => {
      try {
        const res = await sharedGet('/api/ui/agents');
        if (!res.ok) return;
        const body = (await res.json()) as { agents?: { name: string; project?: string | null }[] };
        if (alive) setAgentProjects(new Map((body.agents ?? []).map((a) => [a.name, a.project ?? null])));
      } catch { /* no mapping: a chosen project shows only what carries its own project until the next read */ }
    })();
    return () => { alive = false; };
  }, [slug]);

  return agentProjects;
}
