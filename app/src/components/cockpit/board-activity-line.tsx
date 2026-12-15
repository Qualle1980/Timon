'use client';

/**
 * One line next to the project picker: how many jobs run right now (helpers
 * of every mission plus missions without helpers), the newest of them, and
 * how many worker places are taken. A click opens the full list with each
 * job's running time. It refreshes on the same stream events as the Jobs tab
 * and otherwise only every 30 s: no live picture, no busy polling.
 */
import { useEffect, useState } from 'react';
import { boardActivity, workerSeats, type ActivityItem, type BoardActivity } from '@/lib/board-activity';
import { formatElapsed } from '@/lib/elapsed';
import { usePlaces } from '@/lib/places-store';
import type { WorkerJobMission } from '@/lib/worker-jobs';
import { sseOn } from '@/lib/sse-stream';
import { t } from '@/lib/i18n';
import { helperStreamEvent } from '@/plugins-client/kanban/worker-jobs-panel';

const FALLBACK_MS = 30_000;

function useBoardActivity(): { act: BoardActivity | null; now: number } {
  const [missions, setMissions] = useState<WorkerJobMission[] | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const res = await fetch('/api/ui/missions?status=running&limit=200', { cache: 'no-store' });
        if (!alive || !res.ok) return;
        const body = (await res.json()) as { missions?: WorkerJobMission[] };
        setMissions(body.missions ?? []);
        setNow(Date.now());
      } catch { /* keep the last line */ }
    }
    const bump = () => { clearTimeout(timer); timer = setTimeout(() => { void refresh(); }, 400); };
    void refresh();
    const poll = setInterval(() => { void refresh(); }, FALLBACK_MS);
    const stops = [
      sseOn('mission_started', bump),
      sseOn('mission_complete', bump),
      sseOn('turn_started', bump),
      sseOn('turn_complete', bump),
      sseOn('event', (ev) => {
        try { if (helperStreamEvent(JSON.parse(String(ev.data)))) bump(); } catch { /* ignore malformed */ }
      }),
    ];
    return () => { alive = false; clearInterval(poll); clearTimeout(timer); for (const stop of stops) stop(); };
  }, []);
  return { act: missions === null ? null : boardActivity(missions, now), now };
}

function itemText(item: ActivityItem): string {
  return item.role
    ? t('cockpit.board.activity.listHelper', { agent: item.agent, role: item.role, text: item.text })
    : t('cockpit.board.activity.listMission', { agent: item.agent, text: item.text });
}

export function BoardActivityLine() {
  const { act, now } = useBoardActivity();
  const seats = workerSeats(usePlaces());
  const [open, setOpen] = useState(false);
  if (!act) return null;
  const busy = act.kind === 'busy' ? act : null;
  const line = busy ? `${itemText(busy.latest)} · ${t('cockpit.board.activity.minutes', { minutes: busy.minutes })}` : t('cockpit.board.activity.idle');
  const count = busy ? t('cockpit.board.activity.count', { count: busy.total }) : '';
  const seatsText = seats ? t('cockpit.board.activity.workers', seats) : '';
  return (
    <div
      className="relative flex min-w-0 flex-1 items-center gap-2 px-2 pt-2 text-sm md:px-3 md:pt-3"
      role="status"
      aria-live="polite"
      data-board-activity={act.kind}
    >
      <button
        type="button"
        disabled={!busy}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={busy ? open : undefined}
        aria-label={busy ? t('cockpit.board.activity.showAll') : undefined}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left disabled:cursor-default"
        data-board-activity-toggle=""
      >
        <span
          aria-hidden
          className={busy ? 'size-2 shrink-0 rounded-full bg-primary' : 'size-2 shrink-0 rounded-full bg-muted-foreground/40'}
        />
        {count ? <span className="shrink-0 font-medium text-foreground" data-board-activity-count="">{count}</span> : null}
        <span className="min-w-0 truncate text-muted-foreground" title={line}>{line}</span>
      </button>
      {seatsText ? (
        <span className="shrink-0 whitespace-nowrap text-muted-foreground" data-board-activity-workers="">{seatsText}</span>
      ) : null}
      {busy && open ? (
        <ul
          className="absolute left-2 right-2 top-full z-30 mt-1 max-h-72 space-y-1 overflow-y-auto rounded-md bg-popover p-2 text-popover-foreground shadow-lg ring-1 ring-foreground/10 md:left-3 md:right-3"
          data-board-activity-list=""
        >
          {busy.items.map((item) => (
            <li key={item.key} className="flex min-w-0 items-baseline gap-2" data-board-activity-item={item.key}>
              <span className="min-w-0 flex-1 truncate" title={itemText(item)}>{itemText(item)}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">{formatElapsed(now - item.startedAt)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
