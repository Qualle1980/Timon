'use client';

/**
 * "Blocked": the Kanban tasks an agent stopped, with the reason it gave, the
 * oldest block first. A row opens the task's window on the board, where it
 * is read, edited or sent back to work; the widget itself changes nothing.
 *
 * The read and its refresh are shared (`blocked-tasks-read.ts`).
 */

import Link from 'next/link';
import { useChatRail } from '@/components/chat/chat-rails';
import { Tile } from '@/components/tile';
import type { WidgetProps } from '@/components/widget-host/widget-props';
import { boardFilter, boardFilterSlug, useBoardScope } from '@/lib/board-project';
import { taskHref, type BlockerRow } from '@/lib/blockers';
import { formatElapsed } from '@/lib/elapsed';
import { t } from '@/lib/i18n';
import { useAgentProjects } from '@/lib/use-agent-projects';
import { useEffect, useMemo, useState } from 'react';
import { readBlockerRows, useBlockedTasks } from './blocked-tasks-read';

export function BlockersWidget({ handle, className }: WidgetProps) {
  const { tasks, readAt } = useBlockedTasks();
  const [ticked, setNow] = useState(() => Date.now());
  const now = Math.max(ticked, readAt);

  // In a chat's rail the conversation's project decides, then the board's;
  // anywhere else every project is shown. On a board waiting for a new project
  // no existing task is its own: nothing is listed.
  const filter = boardFilter(useChatRail()?.slug ?? null, useBoardScope());
  const slug = boardFilterSlug(filter);
  const fresh = filter.kind === 'fresh';
  const agentProjects = useAgentProjects(slug);

  const rows = useMemo(() => (fresh ? [] : readBlockerRows(tasks, agentProjects, slug)), [fresh, tasks, agentProjects, slug]);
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

export function BlockerItem({ row, now }: { row: BlockerRow; now: number }) {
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
