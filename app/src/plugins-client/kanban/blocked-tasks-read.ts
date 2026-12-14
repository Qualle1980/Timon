'use client';

/**
 * The read behind the blocked Kanban tasks, shared by the cockpit cards that
 * list them.
 *
 * Load: a task is blocked by its own mission, so the end of a mission says
 * when to read again; the poll only catches a block made by hand, once a
 * minute. The daemon filters by status only: the project is applied by
 * `readBlockerRows`.
 */

import { useEffect, useState } from 'react';
import { daemonMessageText } from '@/lib/api-error';
import { blockerRows, type BlockedTask, type BlockerRow } from '@/lib/blockers';
import { t } from '@/lib/i18n';
import type { NeedsYouSource } from '@/lib/needs-you';
import { sseOn } from '@/lib/sse-stream';
import { preferStopReason } from '@/lib/stop-reason';

const POLL_MS = 60_000;

export type BlockedTasks = {
  tasks: BlockedTask[];
  /** When the list was last read (ms); 0 before the first read. */
  readAt: number;
  /** `failed` only while no read has answered yet: a later failure keeps the last list. */
  source: NeedsYouSource;
};

/** The tasks with status BLOCKED, kept current. */
export function useBlockedTasks(): BlockedTasks {
  const [state, setState] = useState<BlockedTasks>({ tasks: [], readAt: 0, source: 'loading' });

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const failed = () => { if (alive) setState((s) => (s.source === 'loading' ? { ...s, source: 'failed' } : s)); };
    async function refresh() {
      try {
        const res = await fetch('/api/ui/tasks?status=BLOCKED', { cache: 'no-store' });
        if (!res.ok) { failed(); return; }
        const body = (await res.json()) as { tasks?: BlockedTask[] };
        if (!alive) return;
        setState({ tasks: body.tasks ?? [], readAt: Date.now(), source: 'ready' });
      } catch { failed(); /* the list keeps its last state */ }
    }
    void refresh();
    const poll = setInterval(() => { void refresh(); }, POLL_MS);
    // Several missions ending together: one read per burst.
    const stop = sseOn('mission_complete', () => {
      clearTimeout(timer);
      timer = setTimeout(() => { void refresh(); }, 500);
    });
    return () => {
      alive = false;
      clearInterval(poll);
      clearTimeout(timer);
      stop();
    };
  }, []);

  return state;
}

/** The rows of the blocked tasks, their reasons read in the reader's language. */
export function readBlockerRows(
  tasks: readonly BlockedTask[],
  agentProjects: ReadonlyMap<string, string | null>,
  slug: string | null,
): BlockerRow[] {
  return blockerRows(tasks, agentProjects, slug, {
    fallback: t('cockpit.blockers.noReason'),
    // Prefer "stopped (by the General)" over a coded user_stop that only
    // says "stopped by hand".
    readReason: (code, text) => preferStopReason(text, daemonMessageText(code, text)),
  });
}
