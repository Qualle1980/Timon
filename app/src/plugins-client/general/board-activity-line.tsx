'use client';

/**
 * One line next to the project picker: what runs right now, helpers
 * included (the person, 13/12/2026, after ten minutes of "thinking" while a
 * checker worked). It refreshes on the same stream events as the Jobs tab
 * and otherwise only every 30 s: no live picture, no busy polling.
 */
import { useEffect, useState } from 'react';
import { boardActivity, type BoardActivity } from '@/lib/board-activity';
import type { WorkerJobMission } from '@/lib/worker-jobs';
import { sseOn } from '@/lib/sse-stream';
import { t } from '@/lib/i18n';
import { helperStreamEvent } from '@/plugins-client/kanban/worker-jobs-panel';

const FALLBACK_MS = 30_000;

function useBoardActivity(): BoardActivity | null {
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
  return missions === null ? null : boardActivity(missions, now);
}

export function BoardActivityLine() {
  const act = useBoardActivity();
  if (!act) return null;
  const text = act.kind === 'idle'
    ? t('cockpit.board.activity.idle')
    : act.helper
      ? t('cockpit.board.activity.helper', {
        agent: act.agent,
        role: act.helper.role,
        step: act.helper.step ?? act.helper.description ?? '',
        minutes: act.minutes,
      })
      : t('cockpit.board.activity.mission', { agent: act.agent, title: act.title, minutes: act.minutes });
  const more = act.kind === 'busy' && act.more > 0 ? t('cockpit.board.activity.more', { count: act.more }) : '';
  return (
    <div
      className="flex min-w-0 flex-1 items-center gap-2 px-2 pt-2 text-sm md:px-3 md:pt-3"
      role="status"
      aria-live="polite"
      data-board-activity={act.kind}
    >
      <span
        aria-hidden
        className={act.kind === 'idle' ? 'size-2 shrink-0 rounded-full bg-muted-foreground/40' : 'size-2 shrink-0 rounded-full bg-primary'}
      />
      <span className="min-w-0 truncate text-muted-foreground" title={`${text}${more ? ` ${more}` : ''}`}>
        {text}
        {more ? <span className="ml-2 text-muted-foreground/70">{more}</span> : null}
      </span>
    </div>
  );
}
