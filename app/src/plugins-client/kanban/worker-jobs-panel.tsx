'use client';

/**
 * Running-worker cards for the Jobs panel: provider logo + model, task title,
 * start time, runtime, optional progress bar, optional forecast end, optional
 * cost / tokens, optional PR link, and a yellow stall warning when the daemon
 * sets `stalled_since`. Progress and cost fields come from the mission list
 * when the daemon sends them; without them the card invents nothing.
 */

import { useEffect, useMemo, useState, type MouseEvent } from 'react';
import { BrandMark } from '@/components/brand-mark';
import { ChatLink } from '@/components/chat/chat-link';
import { useChatRail } from '@/components/chat/chat-rails';
import { taskModelMark } from '@/lib/kanban-card';
import { backendLabel, useBackendCatalog, type BackendCatalog, type BackendName } from '@/lib/backends';
import { boardFilter, boardFilterSlug, useBoardScope } from '@/lib/board-project';
import { chatHref } from '@/lib/chat-island-params';
import { formatElapsed } from '@/lib/elapsed';
import { formatTime } from '@/lib/intl';
import { t } from '@/lib/i18n';
import { ALL_FILTER } from '@/lib/kanban-filters';
import { useAgentProjects } from '@/lib/agent-projects';
import {
  prWorkingByMission,
  type PrWorkingLink,
  type PrWorkingMission,
  type PrWorkingPull,
  type PrWorkingTask,
} from '@/lib/pr-working';
import { sharedGet } from '@/lib/shared-read';
import { sseOn } from '@/lib/sse-stream';
import { cn } from '@/lib/utils';
import {
  formatWorkerJobTokens,
  formatWorkerJobUsd,
  workerJobCards,
  workerJobChatMission,
  workerJobOverdue,
  workerJobQuietMinutes,
  type WorkerJobCard,
  type WorkerJobMission,
} from '@/lib/worker-jobs';
import { forgeHref } from './pull-request-page-api';
import { aggregatePullAnswers, projectsForPullAggregation } from './pull-requests-aggregate';
import type { PullRequestList } from './pull-requests-model';

/** Slow catch-up only: mission start/end arrives on the stream. */
const POLL_MS = 60_000;

const projectPullsPath = (slug: string) => `/api/ui/projects/${encodeURIComponent(slug)}/pull-requests`;

/** A localhost preview a mission announced for the Jobs panel. */
export type WorkerJobPreview = {
  project: string;
  url: string;
  label: string | null;
  missionId: string;
  updatedAt: number;
};

export function WorkerJobsPanel() {
  const [missions, setMissions] = useState<WorkerJobMission[]>([]);
  const [previews, setPreviews] = useState<WorkerJobPreview[]>([]);
  const [prByMission, setPrByMission] = useState<ReadonlyMap<string, PrWorkingLink>>(() => new Map());
  const [now, setNow] = useState(() => Date.now());
  const catalog = useBackendCatalog();
  // A board waiting for a new project (`fresh`) lists only the work of agents of no project:
  // the General's own chat and its helpers. No existing project's job, preview or pull request.
  const filter = boardFilter(useChatRail()?.slug ?? null, useBoardScope());
  const slug = boardFilterSlug(filter);
  const fresh = filter.kind === 'fresh';

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const [missionsRes, previewsRes] = await Promise.all([
          fetch('/api/ui/missions?status=running&limit=200', { cache: 'no-store' }),
          fetch('/api/ui/previews', { cache: 'no-store' }),
        ]);
        if (!alive) return;
        if (missionsRes.ok) {
          const body = (await missionsRes.json()) as { missions?: WorkerJobMission[] };
          setMissions(body.missions ?? []);
        }
        if (previewsRes.ok) {
          const body = (await previewsRes.json()) as { previews?: WorkerJobPreview[] };
          setPreviews(body.previews ?? []);
        }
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
      // Helper start/progress/end arrives as ordinary mission stream events.
      sseOn('event', (ev) => {
        try {
          const data = JSON.parse(String(ev.data)) as {
            type?: string;
            payload?: { subtype?: string; message?: { content?: unknown } };
          };
          if (helperStreamEvent(data)) bump();
        } catch { /* ignore malformed */ }
      }),
    ];
    return () => {
      alive = false;
      clearInterval(poll);
      clearTimeout(timer);
      if (typeof window !== 'undefined') window.removeEventListener('timon:projects-changed', onProjects);
      for (const stop of stops) stop();
    };
  }, []);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refreshPrLinks() {
      try {
        const [tasksRes, pulls] = await Promise.all([
          fetch('/api/ui/tasks?status=IN_PROGRESS', { cache: 'no-store' }),
          fresh ? Promise.resolve([]) : loadPullsForJobs(slug),
        ]);
        if (!alive) return;
        if (!tasksRes.ok) {
          setPrByMission(new Map());
          return;
        }
        const tj = (await tasksRes.json()) as { tasks?: PrWorkingTask[] };
        if (!alive) return;
        setPrByMission(prWorkingByMission(
          pulls,
          missions as PrWorkingMission[],
          tj.tasks ?? [],
        ));
      } catch {
        if (alive) setPrByMission(new Map());
      }
    }
    void refreshPrLinks();
    const bump = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { void refreshPrLinks(); }, 400);
    };
    const onProjects = () => { bump(); };
    if (typeof window !== 'undefined') window.addEventListener('timon:projects-changed', onProjects);
    const stops = [
      sseOn('mission_started', bump),
      sseOn('mission_complete', bump),
      sseOn('task_done', bump),
      sseOn('task_blocked', bump),
    ];
    return () => {
      alive = false;
      clearTimeout(timer);
      if (typeof window !== 'undefined') window.removeEventListener('timon:projects-changed', onProjects);
      for (const stop of stops) stop();
    };
  }, [missions, slug, fresh]);

  // Read again when a worker the map does not know shows up: the General creates them on the fly.
  const agentProjects = useAgentProjects(!!slug || fresh, missions.map((m) => m.agent_name));
  const cards = useMemo(
    () => workerJobCards(missions, agentProjects, slug, fresh),
    [missions, agentProjects, slug, fresh],
  );
  const visiblePreviews = useMemo(
    () => (fresh ? [] : slug && slug !== ALL_FILTER
      ? previews.filter((p) => p.project === slug)
      : previews),
    [previews, slug, fresh],
  );

  useEffect(() => {
    if (cards.length === 0 && visiblePreviews.length === 0) return;
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [cards.length, visiblePreviews.length]);

  if (cards.length === 0 && visiblePreviews.length === 0) {
    return (
      <p data-worker-jobs-empty="" className="px-1 py-2 text-xs text-muted-foreground">
        {t('workerJobs.empty')}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      {visiblePreviews.length > 0 && (
        <ul
          data-worker-job-previews=""
          className="flex flex-col gap-1"
          aria-label={t('workerJobs.previewsLabel')}
        >
          {visiblePreviews.map((preview) => (
            <WorkerJobPreviewRow key={preview.project} preview={preview} now={now} />
          ))}
        </ul>
      )}
      {cards.length === 0 ? (
        <p data-worker-jobs-empty="" className="px-1 py-2 text-xs text-muted-foreground">
          {t('workerJobs.empty')}
        </p>
      ) : (
        <ul data-worker-jobs="" className="flex flex-col gap-1.5" aria-label={t('workerJobs.listLabel')}>
          {cards.map((card) => (
            <WorkerJobCardRow
              key={card.missionId}
              card={card}
              now={now}
              catalog={catalog}
              pr={prByMission.get(card.missionId) ?? null}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

/** Opens the announced localhost URL in a new tab (the built-in browser has no URL-open API). */
export function openWorkerJobPreview(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** Exported for headless preview-row tests. */
export function WorkerJobPreviewRow({
  preview,
  now,
}: {
  preview: WorkerJobPreview;
  now: number;
}) {
  const announced = formatTime(preview.updatedAt);
  const age = formatElapsed(Math.max(0, now - preview.updatedAt));
  return (
    <li
      data-worker-job-preview={preview.project}
      className="rounded-xl border border-border/60 bg-card/70 px-3 py-2"
    >
      <button
        type="button"
        data-worker-job-preview-open=""
        className="text-left text-[12px] font-medium text-primary hover:underline"
        title={preview.url}
        onClick={() => openWorkerJobPreview(preview.url)}
      >
        {t('workerJobs.openPreview')}
      </button>
      <p className="mt-0.5 text-[11px] text-muted-foreground">
        {preview.label ? (
          <span data-worker-job-preview-label="">{preview.label}</span>
        ) : (
          <span data-worker-job-preview-project="">{preview.project}</span>
        )}
        <span
          className="ml-2 tabular-nums"
          data-worker-job-preview-time=""
          title={t('workerJobs.previewAnnouncedAt', { time: announced })}
        >
          {t('workerJobs.previewSince', { time: age })}
        </span>
      </p>
    </li>
  );
}

/** True when a global SSE `event` may have changed a mission's helper list. */
export function helperStreamEvent(data: {
  type?: string;
  payload?: { subtype?: string; message?: { content?: unknown } };
}): boolean {
  const type = data.type;
  if (type === 'system') {
    const sub = data.payload?.subtype;
    return sub === 'background_tasks_changed'
      || sub === 'task_started'
      || sub === 'task_progress'
      || sub === 'task_updated'
      || sub === 'task_notification';
  }
  if (type === 'tool_progress') return true;
  if (type === 'assistant' || type === 'user') {
    const content = data.payload?.message?.content;
    if (!Array.isArray(content)) return false;
    return content.some((b) => {
      const block = b && typeof b === 'object' ? b as { type?: string; name?: string } : null;
      return block?.type === 'tool_use' && block.name === 'Agent'
        || block?.type === 'tool_result';
    });
  }
  return false;
}

async function loadPullsForJobs(slug: string | null): Promise<PrWorkingPull[]> {
  if (slug && slug !== ALL_FILTER) {
    const res = await sharedGet(projectPullsPath(slug));
    if (!res.ok) return [];
    const list = (await res.json()) as PullRequestList;
    return list.pulls ?? [];
  }
  const pr = await sharedGet('/api/ui/projects');
  if (!pr.ok) return [];
  const pj = (await pr.json().catch(() => ({}))) as { projects?: { slug: string }[] };
  const slugs = projectsForPullAggregation((pj.projects ?? []).map((p) => p.slug));
  const answers = await Promise.all(slugs.map(async (s) => {
    try {
      const res = await sharedGet(projectPullsPath(s));
      if (!res.ok) return { slug: s, list: null as PullRequestList | null };
      return { slug: s, list: (await res.json()) as PullRequestList };
    } catch {
      return { slug: s, list: null as PullRequestList | null };
    }
  }));
  return aggregatePullAnswers(answers);
}

/** Exported for headless card tests (cost line, PR link, stall colour). */
export function WorkerJobCardRow({
  card,
  now,
  catalog,
  pr,
}: {
  card: WorkerJobCard;
  now: number;
  catalog: BackendCatalog;
  pr: PrWorkingLink | null;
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
  const estimateSourceLabel = card.estimateSource === 'general'
    ? t('workerJobs.estimateGeneral')
    : card.estimateSource === 'history'
      ? t('workerJobs.estimateHistory')
      : null;
  const overdue = workerJobOverdue(card.estimatedEndAt, now);
  const modelLine = card.generalHelpers
    ? t('workerJobs.general')
    : ([providerName, card.modelLabel].filter(Boolean).join(' · ')
      || card.modelLabel
      || providerName
      || t('workerJobs.unknownModel'));
  const title = card.generalHelpers ? t('workerJobs.general') : card.title;
  const stalled = card.stalledSince != null;
  const quietMinutes = stalled ? workerJobQuietMinutes(card.stalledSince!, now) : null;
  const costText = costLine(card);
  const prHref = pr ? forgeHref(pr.url) : null;

  return (
    <li
      data-worker-job={card.missionId}
      data-worker-job-stalled={stalled ? '' : undefined}
      data-worker-job-general={card.generalHelpers ? '' : undefined}
      className={cn(
        'rounded-xl border transition-colors',
        stalled
          ? 'border-[hsl(var(--warning)/0.55)] bg-[hsl(var(--warning)/0.10)] hover:border-[hsl(var(--warning)/0.75)] hover:bg-[hsl(var(--warning)/0.14)]'
          : 'border-border/60 bg-card/70 hover:border-primary/60 hover:bg-card/90',
      )}
    >
      <ChatLink
        href={chatHref(card.agent, workerJobChatMission(card))}
        title={card.generalHelpers ? t('workerJobs.openGeneral') : t('workerJobs.open')}
        className="block px-3 pt-2 pb-1"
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
          {title}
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
              {estimateSourceLabel && (
                <span data-worker-job-eta-source="" className="ml-1">
                  ({estimateSourceLabel})
                </span>
              )}
            </span>
          )}
          {overdue && (
            <span
              data-worker-job-overdue=""
              className="ml-2 text-[hsl(var(--warning))]"
            >
              {t('workerJobs.overdue')}
            </span>
          )}
          {quietMinutes != null && (
            <span
              data-worker-job-quiet=""
              className="ml-2 text-[hsl(var(--warning))]"
            >
              {t('workerJobs.quietFor', { minutes: quietMinutes })}
            </span>
          )}
        </p>
        {costText && (
          <p className="mt-0.5 text-[11px] tabular-nums text-muted-foreground" data-worker-job-cost="">
            {costText}
          </p>
        )}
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
      {card.helpers.length > 0 && (
        <ul
          className="mx-3 mb-2 flex flex-col gap-1 rounded-lg bg-muted/40 px-2 py-1.5"
          data-worker-job-helpers=""
          aria-label={t('workerJobs.helpersLabel')}
        >
          {card.helpers.map((h) => {
            const helperRuntime = formatElapsed(now - h.startedAt);
            return (
              <li
                key={h.taskId}
                data-worker-job-helper={h.taskId}
                className="rounded-md bg-muted/40 px-2 py-1"
              >
                <div className="flex items-baseline gap-1.5 text-[11px]">
                  <span className="shrink-0 font-medium text-foreground" data-worker-job-helper-role="">
                    {h.role}
                  </span>
                  {h.description && (
                    <span className="min-w-0 flex-1 truncate text-muted-foreground" data-worker-job-helper-desc="">
                      {h.description}
                    </span>
                  )}
                  <span
                    className="flex-none tabular-nums text-muted-foreground"
                    data-worker-job-helper-runtime=""
                    title={t('workerJobs.helperRunningFor')}
                  >
                    {t('workerJobs.helperSince', { time: helperRuntime })}
                  </span>
                </div>
                {h.step && (
                  <p className="mt-0.5 truncate text-[10.5px] text-muted-foreground" data-worker-job-helper-step="">
                    {h.step}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {pr && prHref && (
        <div className="px-3 pb-2">
          <a
            href={prHref}
            target="_blank"
            rel="noopener noreferrer"
            data-worker-job-pr={String(pr.number)}
            title={t('workerJobs.prLinkLabel', { number: pr.number })}
            className="text-[11px] text-primary hover:underline"
            onClick={(e: MouseEvent<HTMLAnchorElement>) => e.stopPropagation()}
          >
            {t('workerJobs.prLink', { number: pr.number })}
          </a>
        </div>
      )}
    </li>
  );
}

function costLine(card: WorkerJobCard): string | null {
  const cost = card.cost;
  if (!cost) return null;
  const usd = cost.costUsd != null ? formatWorkerJobUsd(cost.costUsd) : null;
  const tokens = cost.tokens != null ? formatWorkerJobTokens(cost.tokens) : null;
  if (usd && tokens) return t('workerJobs.costWithTokens', { cost: usd, tokens });
  if (usd) return t('workerJobs.costOnly', { cost: usd });
  if (tokens) return t('workerJobs.tokensOnly', { tokens });
  return null;
}
