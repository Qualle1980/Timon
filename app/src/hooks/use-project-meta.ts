'use client';

import { useEffect, useState } from 'react';
import { sharedGet } from '@/lib/shared-read';

/** Fired on `window` when a project, or which chats belong to one, changed. */
export const PROJECTS_CHANGED_EVENT = 'timon:projects-changed';

/** Tells every mounted reader that a project's name, colour or logo changed
 *  (the project's window, opened from a chat, renames the pill it came from), or the
 *  chats filed under it: the chat list reads its rows again. */
export function announceProjectsChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(PROJECTS_CHANGED_EVENT));
}

export type ProjectMeta = {
  color: string | null;
  icon: string | null;
  name: string | null;
};

/**
 * A project's real color + logo, indexed by slug. Shared: a single
 * `/api/ui/projects` fetch per component that mounts the hook (the Kanban
 * needs it for N cards — the table loads once, not per card).
 */
export function useProjectMeta(): Map<string, ProjectMeta> {
  const [map, setMap] = useState<Map<string, ProjectMeta>>(() => new Map());
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const again = () => setRound((n) => n + 1);
    window.addEventListener(PROJECTS_CHANGED_EVENT, again);
    return () => window.removeEventListener(PROJECTS_CHANGED_EVENT, again);
  }, []);
  useEffect(() => {
    let off = false;
    sharedGet('/api/ui/projects')
      .then((r) => (r.ok ? r.json() : { projects: [] }))
      .then((j) => {
        if (off) return;
        const m = new Map<string, ProjectMeta>();
        const arr = (j.projects ?? []) as Array<{
          slug: string;
          color?: string | null;
          icon?: string | null;
          name?: string | null;
        }>;
        for (const p of arr) {
          m.set(p.slug, { color: p.color ?? null, icon: p.icon ?? null, name: p.name ?? null });
        }
        setMap(m);
      })
      .catch(() => {});
    return () => { off = true; };
  }, [round]);
  return map;
}
