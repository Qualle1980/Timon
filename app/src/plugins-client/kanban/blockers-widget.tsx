'use client';

/**
 * "Blocked": the Kanban tasks an agent stopped, with the reason it gave, the
 * oldest block first. A row opens the task's window on the board, where it
 * is read, edited or sent back to work; the widget itself changes nothing.
 *
 * Load: a task is blocked by its own mission, so the end of a mission says
 * when to read again; the poll only catches a block made by hand, once a
 * minute. The daemon filters by status only: the project is applied here.
 */

import Link from 'next/link';
import { useChatRail } from '@/components/chat/chat-rails';
import { Tile } from '@/components/tile';
import type { WidgetProps } from '@/components/widget-host/widget-props';
import { daemonMessageText } from '@/lib/api-error';
import { effectiveProject, useBoardProject } from '@/lib/board-project';
import { blockerRows, taskHref, type BlockedTask, type BlockerRow } from '@/lib/blockers';
import { preferStopReason } from '@/lib/stop-reason';
import { formatElapsed } from '@/lib/elapsed';
import { t } from '@/lib/i18n';
import { sharedGet } from '@/lib/shared-read';
import { sseOn } from '@/lib/sse-stream';
import { useEffect, useMemo, useState } from 'react';

const POLL_MS = 60_000;

export function BlockersWidget({ handle, className }: WidgetProps) {
  const [tasks, setTasks] = useState<BlockedTask[]>([]);
  const [agentProjects, setAgentProjects] = useState<ReadonlyMap<string, string | null>>(new Map());
  const [now, setNow] = useState(() => Date.now());

  // In a chat's rail the conversation's project decides, then the board's;
  // anywhere else every project is shown.
  const slug = effectiveProject(useChatRail()?.slug ?? null, useBoardProject(), null);

  useEffect(() => {
    if (!slug) return;
    let alive = true;
    void (async () => {
      try {
        const res = await sharedGet('/api/ui/agents');
        if (!res.ok) return;
        const body = (await res.json()) as { agents?: { name: string; project?: string | null }[] };
        if (alive) setAgentProjects(new Map((body.agents ?? []).map((a) => [a.name, a.project ?? null])));
      } catch { /* no mapping: only the tasks with a project of their own show until the next read */ }
    })();
    return () => { alive = false; };
  }, [slug]);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const res = await fetch('/api/ui/tasks?status=BLOCKED', { cache: 'no-store' });
        if (!res.ok) return;
        const body = (await res.json()) as { tasks?: BlockedTask[] };
        if (!alive) return;
        setTasks(body.tasks ?? []);
        setNow(Date.now());
      } catch { /* the list keeps its last state */ }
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

  const rows = useMemo(
    () => blockerRows(tasks, agentProjects, slug, {
      fallback: t('cockpit.blockers.noReason'),
      // Prefer "stopped (by the General)" over a coded user_stop that only
      // says "stopped by hand".
      readReason: (code, text) => preferStopReason(text, daemonMessageText(code, text)),
    }),
    [tasks, agentProjects, slug],
  );
  const blocked = rows.length > 0;

  // The blocked times move while something is blocked, and only then.
  useEffect(() => {
    if (!blocked) return;
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, [blocked]);

  return (
    <Tile title={t('cockpit.blockers.title')} subtitle={blocked ? String(rows.length) : null} actions={handle} className={className} bodyClassName="p-3">
      {blocked ? (
        <ul className="pointer-events-auto flex flex-1 flex-col gap-2 overflow-y-auto pr-1 scrollbar-none">
          {rows.map((row) => <BlockerItem key={row.taskId} row={row} now={now} />)}
        </ul>
      ) : (
        <p className="px-1 py-3 text-center text-[11px] text-muted-foreground">{t('cockpit.blockers.none')}</p>
      )}
    </Tile>
  );
}

function BlockerItem({ row, now }: { row: BlockerRow; now: number }) {
  return (
    <li>
      <Link
        href={taskHref(row.taskId)}
        title={t('cockpit.blockers.open')}
        className="block rounded-xl border border-border/60 bg-card/70 px-3 py-2 transition-colors hover:border-primary/60 hover:bg-card/90"
      >
        <div className="flex items-center gap-2">
          <span className="size-1.5 flex-none rounded-full bg-destructive" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{row.title}</span>
          <span className="flex-none text-[10.5px] tabular-nums text-muted-foreground" title={t('cockpit.blockers.blockedFor')}>
            {formatElapsed(now - row.since)}
          </span>
        </div>
        <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{row.agent}</p>
        <p className="mt-0.5 line-clamp-2 text-[11px] text-destructive">{row.reason}</p>
      </Link>
    </li>
  );
}
