'use client';

import { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import { toast } from 'sonner';

import { cn } from '@/lib/utils';
import { t } from '@/lib/i18n';
import { formatDateTime, formatRelativeTime } from '@/lib/intl';
import { missionDisplayTitle } from '@/lib/mission-title';
import { MISSION_SEARCH_DEBOUNCE_MS, fetchMissionSearch, type MissionSearchAnswer, type MissionSearchResult } from '@/lib/mission-rail-search';
import type { AgentIdentity } from '@/components/agent-avatar';

export type MissionSearchState =
  | { phase: 'idle' }
  | { phase: 'loading'; q: string; previous: MissionSearchAnswer | null }
  | { phase: 'done'; q: string; answer: MissionSearchAnswer }
  | { phase: 'failed'; q: string };

/**
 * The search behind the field: debounced, the request in flight aborted by
 * the next keystroke, so a slow answer never paints over a newer one.
 * `q === null` is the normal list.
 */
export function useMissionSearch(q: string | null): MissionSearchState {
  const [state, setState] = useState<MissionSearchState>({ phase: 'idle' });
  useEffect(() => {
    if (q === null) {
      setState({ phase: 'idle' });
      return;
    }
    // The rows of the previous query stay under the spinner: the list does
    // not collapse and jump on every keystroke.
    setState((prev) => ({
      phase: 'loading',
      q,
      previous: prev.phase === 'done' ? prev.answer : prev.phase === 'loading' ? prev.previous : null,
    }));
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      fetchMissionSearch(q, abort.signal).then(
        (answer) => { if (!abort.signal.aborted) setState({ phase: 'done', q, answer }); },
        () => { if (!abort.signal.aborted) setState({ phase: 'failed', q }); },
      );
    }, MISSION_SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [q]);
  return state;
}

/**
 * The results that replace the mission list while a query is active: one row
 * per mission, the matching words marked, a click reopening the mission the
 * way a row of the normal list does.
 */
export function MissionSearchResults({
  state,
  currentMissionId,
  identityOf,
  onPick,
}: {
  state: Exclude<MissionSearchState, { phase: 'idle' }>;
  currentMissionId: string | null;
  identityOf: (name: string) => AgentIdentity;
  onPick: (id: string) => void;
}) {
  const answer = state.phase === 'done' ? state.answer : state.phase === 'loading' ? state.previous : null;
  const results = answer?.results ?? [];
  return (
    <div className="flex flex-col" data-mission-search-results="" aria-busy={state.phase === 'loading'}>
      <div className="flex items-center gap-1.5 px-2 pb-1 pt-0.5 text-[10.5px] text-muted-foreground/80" role="status">
        {state.phase === 'loading' && <span aria-hidden className="size-2.5 shrink-0 animate-spin rounded-full border border-muted-foreground/60 border-t-transparent" />}
        <span className="min-w-0 truncate">
          {state.phase === 'failed'
            ? t('missionSearch.failed')
            : state.phase === 'loading' && !answer
              ? t('missionSearch.searching')
              : results.length === 0
                ? t('missionSearch.none', { q: state.q })
                : t('missionSearch.count', { count: results.length })}
        </span>
      </div>
      {answer?.indexing && (
        <p className="px-2 pb-1.5 text-[10.5px] leading-snug text-[hsl(var(--warning))]">{t('missionSearch.indexing')}</p>
      )}
      {results.map((result) => (
        <ResultRow
          key={result.mission_id}
          result={result}
          on={result.mission_id === currentMissionId}
          agentLabel={identityOf(result.agent_name).name || result.agent_name}
          onPick={onPick}
        />
      ))}
    </div>
  );
}

function ResultRow({ result, on, agentLabel, onPick }: {
  result: MissionSearchResult;
  on: boolean;
  agentLabel: string;
  onPick: (id: string) => void;
}) {
  const title = missionDisplayTitle(
    { id: result.mission_id, title: result.title, task_title: result.task_title, mission: result.mission },
    t('missionRail.emptyTitle'),
  );
  const shortTaskId = result.task_id ? result.task_id.slice(0, 8) : null;
  return (
    <div className="group relative mb-px" data-mission-search-row={result.mission_id}>
      <button
        type="button"
        onClick={() => onPick(result.mission_id)}
        title={t('missionSearch.open')}
        // `items-stretch` spelled out, as in the rail: the desktop's Chromium
        // gives `<button>` `align-items: flex-start`.
        className={cn(
          'flex w-full flex-col items-stretch gap-1 rounded-md px-2 py-2 pr-8 text-left transition-colors hover:bg-muted/60',
          on && 'bg-primary/[0.08]',
        )}
      >
        <span className="truncate text-[12.5px] font-medium leading-snug">{title.slice(0, 120)}</span>
        {(result.role || result.excerpt.length > 0) && (
          <span className="line-clamp-2 break-words text-[11px] leading-snug text-muted-foreground">
            {result.role && <span className="font-medium text-muted-foreground/80">{t(`missionSearch.role.${result.role}`)} · </span>}
            {result.excerpt.map((part, i) => (part.match
              ? <mark key={i} className="rounded-sm bg-primary/15 px-px text-foreground">{part.text}</mark>
              : <span key={i}>{part.text}</span>))}
          </span>
        )}
        <span className="flex min-w-0 items-center gap-1.5 text-[10px] tabular-nums text-muted-foreground/75">
          <span className="min-w-0 truncate" title={result.agent_name}>{agentLabel}</span>
          {shortTaskId && <span className="shrink-0 text-muted-foreground/60" title={result.task_title ?? result.task_id ?? undefined}>#{shortTaskId}</span>}
          <span className="ml-auto shrink-0 whitespace-nowrap" title={formatDateTime(result.ts)} suppressHydrationWarning>{formatRelativeTime(result.ts)}</span>
        </span>
      </button>
      <button
        type="button"
        title={t('missionSearch.copyId')}
        aria-label={t('missionSearch.copyId')}
        onClick={() => { void navigator.clipboard?.writeText(result.mission_id).then(() => toast.success(result.mission_id), () => {}); }}
        className="absolute right-1.5 top-1.5 grid size-6 place-items-center rounded text-muted-foreground opacity-0 outline-none transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
      >
        <Copy className="size-3.5" />
      </button>
    </div>
  );
}
