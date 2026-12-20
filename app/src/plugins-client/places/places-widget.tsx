'use client';

import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Tile } from '@/components/tile';
import {
  DESTRUCTIVE_MENU_ITEM, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { WidgetProps } from '@/components/widget-host/widget-props';
import { confirmAction } from '@/components/confirm-dialog/confirm-dialog-context';
import { apiErrorMessage } from '@/lib/api-error';
import { t } from '@/lib/i18n';
import { chatHref } from '@/lib/chat-island-params';
import {
  canEnd, endNeedsConfirm, isStalled, machineNotes, minutesSince, placeLabel, placeStatus, type Place, type PlaceState,
} from '@/lib/places';
import { placesNow, refreshPlaces, usePlaces } from '@/lib/places-store';
import { cn } from '@/lib/utils';
import { usePlanQuota } from './plan-quota';
import { costIsPartial, costLabel, useRecentCost } from './recent-cost';

/** Grey free (nothing to look at), green working (pulsing unless the person asked for less motion),
 *  amber waiting, red unavailable: green no longer means "free", so a glance reads what runs.
 *  A silent worker takes the warning token instead (`STALLED_CLASS`). */
const STATE_CLASS: Record<PlaceState, string> = {
  free: 'bg-foreground/[0.06] text-muted-foreground',
  working: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
  idle: 'bg-amber-500/20 text-amber-700 dark:text-amber-400',
  locked: 'bg-red-500/15 text-red-600 dark:text-red-400',
};
const DOT_CLASS: Record<PlaceState, string> = {
  free: 'bg-muted-foreground/60',
  working: 'bg-emerald-500 motion-safe:animate-pulse',
  idle: 'bg-amber-500',
  locked: 'bg-red-500',
};
/** A worker silent mid-turn past the limit: the theme's warning token, no pulse (nothing is moving). */
const STALLED_CLASS = 'bg-warning/20 text-warning';
const STALLED_DOT_CLASS = 'bg-warning';

function statusText(place: Place, now: number): string {
  const s = placeStatus(place, now);
  return t(s.key, s.vars);
}

/** Ends the mission holding `place` through the mission's own stop route, after a question when work would be cut. */
async function endPlace(place: Place): Promise<void> {
  const mission = place.mission;
  if (!mission) return;
  if (endNeedsConfirm(place)) {
    const ok = await confirmAction({
      title: t('cockpit.places.confirmEnd.title', { place: placeLabel(place.id) }),
      description: place.state === 'working' ? t('cockpit.places.confirmEnd.working') : t('cockpit.places.confirmEnd.waiting'),
      confirmLabel: t('cockpit.places.end'),
      destructive: true,
    });
    if (!ok) return;
  }
  try {
    await fetch(`/api/ui/missions/${encodeURIComponent(mission.id)}`, { method: 'DELETE' });
  } finally {
    void refreshPlaces();
  }
}

/** Person-only unlock of a fenced worker slot the daemon locked (out-of-job journal). */
async function unlockPlace(place: Place): Promise<void> {
  if (place.state !== 'locked' || place.lock?.cause !== 'locked') return;
  const ok = await confirmAction({
    title: t('cockpit.places.confirmUnlock.title', { place: placeLabel(place.id) }),
    description: t('cockpit.places.confirmUnlock.body'),
    confirmLabel: t('cockpit.places.unlock'),
  });
  if (!ok) return;
  try {
    const res = await fetch(`/api/ui/maintenance/slots/${encodeURIComponent(place.id)}/unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const body = await res.json().catch(() => ({})) as {
      unlocked?: boolean;
      cause?: { since: string; line: string } | null;
      broker?: {
        stillRefuses?: boolean;
        nextStep?: string | null;
        reason?: string | null;
        reset?: { ok?: boolean; detail?: string } | null;
      };
    };
    if (!res.ok) {
      toast.error(apiErrorMessage(body, t('cockpit.places.unlockFailed')));
      return;
    }
    const cause = body.cause
      ? t('cockpit.places.unlockCause', { since: body.cause.since, line: body.cause.line })
      : t('cockpit.places.unlockNoCause');
    const reset = body.broker?.reset
      ? (body.broker.reset.ok
        ? t('cockpit.places.unlockBrokerResetOk')
        : t('cockpit.places.unlockBrokerResetFailed', { detail: body.broker.reset.detail ?? '' }))
      : '';
    const broker = body.broker?.stillRefuses
      ? t('cockpit.places.unlockBrokerStill', {
        reason: body.broker.reason ?? '',
        nextStep: body.broker.nextStep ?? '',
      })
      : t('cockpit.places.unlockBrokerReady');
    toast.success(
      body.unlocked ? t('cockpit.places.unlockDone') : t('cockpit.places.unlockWasFree'),
      { description: [cause, reset, broker].filter(Boolean).join(' ') },
    );
  } finally {
    void refreshPlaces();
  }
}

/** What the popover and the card row say about the mission holding a place. */
function MissionFacts({ place, now }: { place: Place; now: number }) {
  const m = place.mission;
  if (!m) {
    return (
      <p className="px-2 pb-1 text-xs text-muted-foreground">
        {place.hidden ? t('cockpit.places.hidden') : place.lock?.cause === 'locked' ? statusText(place, now) : place.lock?.reason ?? statusText(place, now)}
      </p>
    );
  }
  const runtime = minutesSince(m.startedAt, now) ?? 0;
  const last = minutesSince(m.lastActivityAt, now) ?? 0;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 px-2 pb-1 text-xs">
      <dt className="text-muted-foreground">{t('cockpit.places.agent')}</dt><dd className="truncate">{m.agent}</dd>
      {m.project && (<><dt className="text-muted-foreground">{t('cockpit.places.project')}</dt><dd className="truncate">{m.project}</dd></>)}
      <dt className="text-muted-foreground">{t('cockpit.places.runtime')}</dt><dd>{t('cockpit.places.minutes', { minutes: runtime })}</dd>
      <dt className="text-muted-foreground">{t('cockpit.places.lastActivity')}</dt><dd>{t('cockpit.places.minutesAgo', { minutes: last })}</dd>
    </dl>
  );
}

/** One marker and its popover: Open goes to the conversation, End stops the mission. */
function PlaceMarker({ place, now, wide = false }: { place: Place; now: number; wide?: boolean }) {
  const router = useRouter();
  const status = statusText(place, now);
  const title = place.mission?.title ?? place.mission?.agent ?? null;
  const stalled = isStalled(place);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            stalled ? STALLED_CLASS : STATE_CLASS[place.state],
            wide && 'w-full justify-start rounded-lg px-2.5 py-1.5 text-xs',
          )}
          aria-label={t('cockpit.places.markerLabel', { place: placeLabel(place.id), status })}
          title={`${placeLabel(place.id)}: ${status}`}
        >
          <span aria-hidden className={cn('size-1.5 rounded-full', stalled ? STALLED_DOT_CLASS : DOT_CLASS[place.state])} />
          {placeLabel(place.id)}
          {wide && (
            <span className="min-w-0 truncate font-normal">
              {status}{title ? ` · ${title}` : ''}
            </span>
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel className="truncate">
          {place.kind === 'general' ? t('cockpit.places.generalPlace') : t('cockpit.places.workerPlace', { place: placeLabel(place.id) })}
          {title ? ` · ${title}` : ''}
        </DropdownMenuLabel>
        <p className="px-2 pb-1 text-xs font-medium">{status}</p>
        <MissionFacts place={place} now={now} />
        {place.mission && (
          <DropdownMenuItem onSelect={() => router.push(chatHref(place.mission!.agent, place.mission!.id))}>
            {t('cockpit.places.open')}
          </DropdownMenuItem>
        )}
        {canEnd(place) && (
          <DropdownMenuItem className={DESTRUCTIVE_MENU_ITEM} onSelect={() => { void endPlace(place); }}>
            {t('cockpit.places.end')}
          </DropdownMenuItem>
        )}
        {place.state === 'locked' && place.lock?.cause === 'locked' && (
          <DropdownMenuItem onSelect={() => { void unlockPlace(place); }} data-testid={`places-unlock-${place.id}`}>
            {t('cockpit.places.unlock')}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** How much of the plan is used, beside the markers; the cost only where the provider has no plan quota. */
function PlanQuotaLabel() {
  const quota = usePlanQuota();
  if (!quota) return null;
  if (quota.kind === 'none') return <RecentCostLabel />;
  if (quota.fiveHours === null && quota.week === null) return null;
  return (
    <span
      className="flex shrink-0 items-center gap-2 self-center text-[11px] tabular-nums text-muted-foreground"
      title={t('cockpit.places.quota.title', { backend: quota.backend })}
    >
      {quota.fiveHours !== null && <span>{t('cockpit.places.quota.fiveHours', { pct: quota.fiveHours })}</span>}
      {quota.week !== null && <span>{t('cockpit.places.quota.week', { pct: quota.week })}</span>}
    </span>
  );
}

/** Today's and the week's cost beside the markers; nothing until a figure is known. */
function RecentCostLabel() {
  const cost = useRecentCost();
  const day = costLabel(cost?.day);
  const week = costLabel(cost?.week);
  if (!day && !week) return null;
  const unknown = Math.max(cost?.week.unknown_cost_turns ?? 0, cost?.day.unknown_cost_turns ?? 0);
  const title = [t('cockpit.places.cost.title'), costIsPartial(cost?.week) ? t('cockpit.places.cost.partial', { count: unknown }) : null]
    .filter(Boolean).join(' ');
  return (
    <span className="flex shrink-0 items-center gap-2 self-center text-[11px] tabular-nums text-muted-foreground" title={title}>
      {day && <span>{t('cockpit.places.cost.today', { cost: day })}</span>}
      {week && <span>{t('cockpit.places.cost.week', { cost: week })}</span>}
    </span>
  );
}

/**
 * Places: who holds the General's place and the three worker places. On the top bar (a
 * compact zone) four markers in a line; anywhere wide (the cockpit), a card with one row per
 * place. Both read the same store, so they never disagree.
 */
export function PlacesWidget({ compact = false, handle, className }: WidgetProps) {
  const board = usePlaces();
  const now = placesNow();
  if (compact) {
    return (
      <>
        <span className="flex shrink-0 items-center gap-1 self-center" role="group" aria-label={t('cockpit.places.title')}>
          {board?.places.map((p) => <PlaceMarker key={p.id} place={p} now={now} />)}
        </span>
        <PlanQuotaLabel />
        {handle}
      </>
    );
  }
  return (
    <Tile title={t('cockpit.places.title')} className={className} actions={handle} bodyClassName="flex flex-col gap-1.5 p-2">
      {!board && <p className="px-1 text-xs text-muted-foreground">{t('cockpit.places.loading')}</p>}
      {board?.places.map((p) => <PlaceMarker key={p.id} place={p} now={now} wide />)}
      {board && board.mode === 'count' && (
        <p className="px-1 pt-1 text-[11px] text-muted-foreground">{t('cockpit.places.countMode')}</p>
      )}
      {machineNotes(board).map((note) => (
        <p key={note.key} data-places-machine={note.key} className="px-1 pt-1 text-[11.5px] text-warning">
          {t(note.key, note.vars)}
        </p>
      ))}
    </Tile>
  );
}
