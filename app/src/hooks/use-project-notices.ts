'use client';

import { useEffect, useState } from 'react';
import { parseProjectNotices, PROJECT_NOTICES_SSE_EVENT, type ProjectNotices } from '@/lib/project-notices';
import { sharedGet } from '@/lib/shared-read';
import { sseOn } from '@/lib/sse-stream';

const NONE: ProjectNotices = new Map();

/** The dots of the projects, kept up to date while the component is on screen. */
export function useProjectNotices(): ProjectNotices {
  const [notices, setNotices] = useState<ProjectNotices>(NONE);
  useEffect(() => {
    let alive = true;
    let latest = 0;
    const read = async () => {
      const mine = ++latest;
      try {
        const r = await sharedGet('/api/ui/project-notices');
        if (!r.ok) return;
        const next = parseProjectNotices(await r.json());
        if (alive && mine === latest) setNotices(next);
      } catch {
        // The next event or return to the window reads it again.
      }
    };
    const again = () => { void read(); };
    // A stream that was cut while the window slept missed its events.
    const shown = () => { if (document.visibilityState === 'visible') again(); };
    again();
    const off = sseOn(PROJECT_NOTICES_SSE_EVENT, again);
    document.addEventListener('visibilitychange', shown);
    return () => {
      alive = false;
      off();
      document.removeEventListener('visibilitychange', shown);
    };
  }, []);
  return notices;
}

/**
 * The chat `missionId` is on screen: what is new in its projects counts as seen, now and whenever
 * something arrives while it stays there. Never while the window is hidden.
 */
export function useMarkChatSeen(missionId: string | null, projects: readonly string[], notices: ProjectNotices): void {
  const unseen = missionId !== null && projects.some((p) => notices.get(p)?.new === true);
  useEffect(() => {
    if (!unseen || missionId === null) return;
    let sent = false;
    const mark = () => {
      if (sent || document.visibilityState !== 'visible') return;
      sent = true;
      fetch('/api/ui/project-notices/seen', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mission_id: missionId }),
      }).then((r) => { if (!r.ok) sent = false; }, () => { sent = false; });
    };
    mark();
    document.addEventListener('visibilitychange', mark);
    return () => document.removeEventListener('visibilitychange', mark);
  }, [missionId, unseen, notices]);
}
