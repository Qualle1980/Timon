'use client';

/**
 * Running-worker cards for the Jobs panel: provider logo + model, task title,
 * start time, runtime, optional progress bar and optional forecast end.
 * Progress fields come from the mission list when the daemon sends them;
 * without them the card shows only "running for …", never an invented percent.
 */

import { useEffect, useMemo, useState } from 'react';
import { BrandMark } from '@/components/brand-mark';
import { ChatLink } from '@/components/chat/chat-link';
import { useChatRail } from '@/components/chat/chat-rails';
import { taskModelMark } from '@/lib/kanban-card';
import { backendLabel, useBackendCatalog, type BackendCatalog, type BackendName } from '@/lib/backends';
import { effectiveProject, useBoardProject } from '@/lib/board-project';
import { chatHref } from '@/lib/chat-island-params';
import { formatElapsed } from '@/lib/elapsed';
import { formatTime } from '@/lib/intl';
import { t } from '@/lib/i18n';
import { sharedGet } from '@/lib/shared-read';
import { sseOn } from '@/lib/sse-stream';
import { cn } from '@/lib/utils';
import {
  workerJobCards,
  type WorkerJobCard,
  type WorkerJobMission,
} from '@/lib/worker-jobs';

/** Slow catch-up only: mission start/end arrives on the stream. */
const POLL_MS = 60_000;

export function WorkerJobsPanel() {
  const [missions, setMissions] = useState<WorkerJobMission[]>([]);
  const [agentProjects, setAgentProjects] = useState<ReadonlyMap<string, string | null>>(new Map());
  const [now, setNow] = useState(() => Date.now());
  const catalog = useBackendCatalog();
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
      } catch { /* no mapping: a chosen project shows nothing until the next read */ }
    })();
    return () => { alive = false; };
  }, [slug]);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const res = await fetch('/api/ui/missions?status=running&limit=200', { cache: 'no-store' });
        if (!res.ok) return;
        const body = (await res.json()) as { missions?: WorkerJobMission[] };
        if (!alive) return;
        setMissions(body.missions ?? []);
        setNow(Date.now());
      } catch { /* keep the last list */ }
    }
    void refresh();
    const poll = setInterval(() => { void refresh(); }, POLL_MS);
    const bump = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { void refresh(); }, 400);
    };
    const onProjects = () => { bump(); };
    if (typeof window !== 'undefined') window.addEventListener('timon:projects-changed', onProjects);
    const stops = [
      sseOn('mission_started', bump),
      sseOn('mission_complete', bump),
      sseOn('turn_started', bump),
      sseOn('turn_complete', bump),
      sseOn('task_done', bump),
      sseOn('task_blocked', bump),
    ];
    return () => {
      alive = false;
      clearInterval(poll);
      clearTimeout(timer);
      if (typeof window !== 'undefined') window.removeEventListener('timon:projects-changed', onProjects);
      for (const stop of stops) stop();
    };
  }, []);

  const cards = useMemo(
    () => workerJobCards(missions, agentProjects, slug),
    [missions, agentProjects, slug],
  );

  useEffect(() => {
    if (cards.length === 0) return;
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [cards.length]);

  if (cards.length === 0) {
    return (
      <p data-worker-jobs-empty="" className="px-1 py-2 text-xs text-muted-foreground">
        {t('workerJobs.empty')}
      </p>
    );
  }

  return (
    <ul data-worker-jobs="" className="flex flex-col gap-1.5" aria-label={t('workerJobs.listLabel')}>
      {cards.map((card) => (
        <WorkerJobCardRow key={card.missionId} card={card} now={now} catalog={catalog} />
      ))}
    </ul>
  );
}

function WorkerJobCardRow({
  card,
  now,
  catalog,
}: {
  card: WorkerJobCard;
  now: number;
  catalog: BackendCatalog;
}) {
  const mark = card.backend
    ? taskModelMark(catalog, {
      effective_backend: card.backend,
      effective_model: card.model,
    })
    : { empty: true as const, inherited: true };
  const providerName = card.backend
    ? backendLabel(catalog, card.backend as BackendName)
    : null;
  const runtime = formatElapsed(now - card.startedAt);
  const started = formatTime(card.startedAt);
  const ends = card.estimatedEndAt != null ? formatTime(card.estimatedEndAt) : null;
  const modelLine = [providerName, card.modelLabel].filter(Boolean).join(' · ')
    || card.modelLabel
    || providerName
    || t('workerJobs.unknownModel');

  return (
    <li>
      <ChatLink
        href={chatHref(card.agent, card.missionId)}
        title={t('workerJobs.open')}
        data-worker-job={card.missionId}
        className="block rounded-xl border border-border/60 bg-card/70 px-3 py-2 transition-colors hover:border-primary/60 hover:bg-card/90"
      >
        <div className="flex items-center gap-2">
          {!mark.empty ? (
            <span
              className="inline-flex shrink-0"
              title={providerName ?? undefined}
              aria-label={providerName ?? undefined}
              data-worker-job-provider={card.backend ?? undefined}
            >
              <BrandMark
                icon={mark.icon}
                brand={mark.brand}
                slug={mark.slug}
                fallbackIcon={mark.fallbackIcon}
                fallbackBrand={mark.fallbackBrand}
                className="size-4"
              />
            </span>
          ) : (
            <span className="size-4 shrink-0 rounded-full bg-muted" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium" data-worker-job-model="">
            {modelLine}
          </span>
          <span
            className="flex-none text-[10.5px] tabular-nums text-muted-foreground"
            title={t('workerJobs.startedAt', { time: started })}
            data-worker-job-started=""
          >
            {started}
          </span>
        </div>
        <p className="mt-0.5 truncate text-[12.5px] font-medium text-foreground" data-worker-job-title="">
          {card.title}
        </p>
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          <span data-worker-job-runtime="" title={t('workerJobs.runningFor')}>
            {card.progress
              ? t('workerJobs.runtime', { time: runtime })
              : t('workerJobs.runningSince', { time: runtime })}
          </span>
          {ends && (
            <span data-worker-job-eta="" className="ml-2">
              {t('workerJobs.eta', { time: ends })}
            </span>
          )}
        </p>
        {card.progress && (
          <div className="mt-1.5" data-worker-job-progress="">
            <div className="mb-0.5 flex items-center justify-between text-[10.5px] tabular-nums text-muted-foreground">
              <span>
                {card.progress.kind === 'steps'
                  ? t('workerJobs.steps', { done: card.progress.done, total: card.progress.total })
                  : t('workerJobs.percent', { pct: card.progress.pct })}
              </span>
              {card.progress.kind === 'steps' && (
                <span>{t('workerJobs.percent', { pct: card.progress.pct })}</span>
              )}
            </div>
            <div
              className="h-1.5 overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-valuenow={card.progress.pct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={cn('h-full rounded-full bg-primary transition-[width]')}
                style={{ width: `${card.progress.pct}%` }}
              />
            </div>
          </div>
        )}
      </ChatLink>
    </li>
  );
}
