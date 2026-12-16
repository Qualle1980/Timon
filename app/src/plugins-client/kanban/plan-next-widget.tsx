'use client';

/**
 * "Next plan packages" for the General board: the open plan's title, progress,
 * and exactly the next three packages still at stage `todo`. Started packages
 * leave this list and show up in Jobs / pull requests instead.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Tile } from '@/components/tile';
import { HUD_SURFACE } from '@/components/cockpit/hud-surface';
import { useBoardScope } from '@/lib/board-project';
import { t } from '@/lib/i18n';
import { subscribePlansChanged } from '@/lib/plans-realtime';
import { cn } from '@/lib/utils';
import type { WidgetProps } from '@/components/widget-host/widget-props';
import type { ClientRealtime } from '@/lib/plugin-host/realtime';
import { planNextLoad, type PlanListResponse, type PlanNextLoad } from './plan-types';

const FALLBACK_POLL_MS = 5_000;

type Load = { kind: 'loading' } | PlanNextLoad;

export function PlanNextWidget({
  realtime,
  handle,
  className,
}: WidgetProps & { realtime: ClientRealtime }) {
  const board = useBoardScope();
  const project = board.kind === 'one' ? board.project : null;
  // A board waiting for a new project has no plan yet: its empty state, and nothing asked of the server.
  const fresh = board.kind === 'new';
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const tour = useRef(0);

  const reload = useCallback(async () => {
    const n = ++tour.current;
    if (fresh) { setLoad({ kind: 'empty' }); return; }
    try {
      const query = new URLSearchParams();
      if (project) query.set('project', project);
      const r = await fetch(`/api/ui/plans?${query.toString()}`, { cache: 'no-store' });
      if (!r.ok) {
        if (n === tour.current) setLoad({ kind: 'empty' });
        return;
      }
      const j = (await r.json()) as PlanListResponse;
      if (n !== tour.current) return;
      setLoad(planNextLoad(j.plans ?? []));
    } catch {
      if (n === tour.current) setLoad({ kind: 'empty' });
    }
  }, [project, fresh]);

  useEffect(() => {
    void reload();
    const off = subscribePlansChanged(realtime, () => { void reload(); });
    const timer = setInterval(() => { void reload(); }, FALLBACK_POLL_MS);
    return () => {
      off();
      clearInterval(timer);
    };
  }, [realtime, reload]);

  const pct = load.kind === 'ready' && load.total > 0
    ? Math.round((100 * load.done) / load.total)
    : 0;

  return (
    <Tile
      title={t('widgetCatalog.planNext.title')}
      actions={handle}
      className={cn(HUD_SURFACE, className)}
      bodyClassName="p-0"
    >
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2">
        {load.kind === 'loading' && (
          <p className="m-0 text-[12px] text-muted-foreground">{t('planNext.loading')}</p>
        )}
        {load.kind === 'empty' && (
          <p data-plan-next-empty="" className="m-0 text-[12.5px] text-muted-foreground">
            {t('planNext.empty')}
          </p>
        )}
        {load.kind === 'closed' && (
          <div data-plan-next-closed={load.plan.id} className="flex flex-col gap-1">
            <p data-plan-next-title="" className="m-0 text-[13px] font-semibold">{load.plan.title}</p>
            <p className="m-0 text-[11.5px] text-muted-foreground">{t('planNext.closed')}</p>
            <p data-plan-next-report="" className="m-0 whitespace-pre-wrap break-words text-[12px] text-foreground">
              {load.report}
            </p>
          </div>
        )}
        {load.kind === 'ready' && (
          <>
            <div>
              <p data-plan-next-title="" className="m-0 text-[13px] font-semibold">{load.plan.title}</p>
              <p className="m-0 text-[11px] tabular-nums text-muted-foreground">
                {t('planNext.progress', { done: load.done, total: load.total })}
              </p>
              <div
                className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted"
                role="progressbar"
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
              </div>
            </div>
            {load.reporting ? (
              <p data-plan-next-reporting="" className="m-0 text-[12px] text-muted-foreground">{t('planNext.reporting')}</p>
            ) : load.next.length === 0 ? (
              <p className="m-0 text-[12px] text-muted-foreground">{t('planNext.noneWaiting')}</p>
            ) : (
              <ol data-plan-next-list="" className="m-0 flex list-decimal flex-col gap-1.5 pl-4 text-[12.5px]">
                {load.next.map((item) => (
                  <li key={item.id} data-plan-next-item={item.id} className="pl-0.5">
                    <span className="font-medium text-foreground">{item.text}</span>
                    {(item.acceptance?.length ?? 0) > 0 && (
                      <ul className="mt-0.5 list-disc pl-4 text-[11px] text-muted-foreground">
                        {item.acceptance!.slice(0, 2).map((line) => (
                          <li key={line}>{line}</li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ol>
            )}
            {load.more > 0 && (
              <Link
                href="/kanban"
                data-plan-next-more=""
                className="text-[11.5px] font-medium text-primary hover:underline"
              >
                {t('planNext.more', { count: load.more })}
              </Link>
            )}
          </>
        )}
      </div>
    </Tile>
  );
}
