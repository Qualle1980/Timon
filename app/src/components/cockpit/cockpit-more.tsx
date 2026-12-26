'use client';

/**
 * The phone's cockpit is the chat; what else the head shows on a wide screen moves to the second
 * pane. `CockpitMoreButton` goes there and back, and names how much waits on the person;
 * `CockpitMoreHead` is the head's rest on top of that pane. Neither exists on a wide screen.
 */
import { useEffect, useState, type ReactElement } from 'react';
import { MessageSquare, Menu } from 'lucide-react';
import { useMobile } from '@/hooks/use-mobile';
import { t } from '@/lib/i18n';
import { MORE_PANE_ATTR, moreIsOpen, useNeedsYouTotal } from '@/lib/phone-cockpit';
import { BoardActivityLine } from './board-activity-line';
import { BoardHealth } from './board-health';
import { BoardPictureOrders } from './board-picture-orders';
import { MorningBriefingCard } from './morning-briefing-card';

const morePane = (): HTMLElement | null => document.querySelector<HTMLElement>(`[${MORE_PANE_ATTR}]`);

export function CockpitMoreButton(): ReactElement {
  const waiting = useNeedsYouTotal();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const track = morePane()?.parentElement;
    if (!track) return;
    const look = () => { const pane = morePane(); if (pane) setOpen(moreIsOpen(pane)); };
    look();
    track.addEventListener('scroll', look, { passive: true });
    return () => track.removeEventListener('scroll', look);
  }, []);
  const go = () => {
    const pane = morePane();
    const track = pane?.parentElement;
    if (!pane || !track) return;
    track.scrollTo({ left: moreIsOpen(pane) ? 0 : track.scrollWidth, behavior: 'smooth' });
  };
  const label = open ? t('cockpit.phone.chat') : t('cockpit.phone.more');
  const Icon = open ? MessageSquare : Menu;
  return (
    <button
      type="button"
      onClick={go}
      aria-label={!open && waiting > 0 ? t('cockpit.phone.moreWaiting', { count: waiting }) : label}
      className="ml-auto mr-2 mt-2 flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-foreground/[0.06] px-3 text-sm font-medium text-foreground"
      data-cockpit-more-toggle=""
    >
      <Icon className="size-4 shrink-0" aria-hidden />
      <span>{label}</span>
      {!open && waiting > 0 ? (
        <span aria-hidden className="flex h-5 min-w-5 items-center justify-center rounded-full bg-[hsl(var(--warning))] px-1 text-xs font-semibold tabular-nums text-background" data-cockpit-waiting="">
          {waiting}
        </span>
      ) : null}
    </button>
  );
}

export function CockpitMoreHead(): ReactElement | null {
  if (!useMobile()) return null;
  return (
    <div className="shrink-0 space-y-1" data-cockpit-more-head="">
      <div className="relative flex min-w-0 items-center">
        <BoardActivityLine />
        <BoardHealth />
      </div>
      <BoardPictureOrders />
      <MorningBriefingCard />
    </div>
  );
}
