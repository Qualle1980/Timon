'use client';

/**
 * The view selector of `/agents`: list / graph, near the shared action bar
 * so it stays clear of the graph's workspace chips under the top bar.
 * Adapted from upstream's slot-driven selector (top-centre) to this fork's
 * layout, where Projects already left the page.
 */

import type { MouseEvent, ReactElement } from 'react';
import { agentsViewHref, type AgentsViewEntry } from '@/lib/agents-views';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';

/** Room reserved above the action bar when the selector is painted. */
export const AGENTS_SWITCH_HEIGHT_VAR = '--timon-agents-switch-h';
export const AGENTS_SWITCH_HEIGHT = 44;

export function AgentsViewSelector({ views, active, onSelect }: {
  views: readonly AgentsViewEntry[];
  active: string;
  onSelect: (key: string) => void;
}): ReactElement | null {
  if (views.length < 2) return null;
  const follow = (event: MouseEvent<HTMLAnchorElement>, key: string) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (key !== active) onSelect(key);
  };
  // Same height as the action bar, to its left — clear of workspace chips and the readout.
  return <nav
    aria-label={t('agentsViews.selector')}
    data-agents-view-selector
    className="fixed bottom-4 left-[calc(var(--timon-nav-w)+1rem)] z-[5] flex max-w-[min(20rem,calc(100%-2rem))] items-center gap-0.5 overflow-x-auto rounded-xl bg-card/90 p-1 shadow-elev-2 backdrop-blur scrollbar-none"
  >
    {views.map((view) => {
      const on = view.key === active;
      const Icon = view.Icon;
      return <a
        key={view.key}
        href={agentsViewHref(views, view.key)}
        onClick={(event) => follow(event, view.key)}
        aria-current={on ? 'page' : undefined}
        data-agents-view={view.key}
        title={view.label}
        className={cn(
          'flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          on ? 'bg-primary text-primary-foreground shadow-elev-1' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
        )}
      >
        <Icon className="size-3.5 shrink-0" />
        <span className="max-w-[9rem] truncate">{view.label}</span>
      </a>;
    })}
  </nav>;
}
