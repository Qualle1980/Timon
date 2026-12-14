'use client';

/**
 * `/agents` — list by default, graph on demand.
 *
 * Upstream keeps every Agents view on this route behind a slot-driven
 * selector. This fork already moved Projects (and Company) onto their own
 * routes, and its slot registry has no `view` metadata, so the page declares
 * its own two views (`list`, `graph`) in `lib/agents-views.ts`. Old links
 * (`?view=grid`, `?view=projects`) still redirect to `/projects`. `?view=company`
 * is ignored (beta, withheld). `?view=canvas` opens the graph.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { TopBar } from '@/components/topbar';
import { PageIslandHost } from '@/components/islands/page-island-host';
import {
  AGENTS_VIEW_PARAM,
  AgentsViewContext,
  agentsPageViews,
  agentsViewHref,
  canonicalAgentsViewKey,
  isAgentsPageView,
  MIGRATED_AGENTS_VIEWS,
  resolveAgentsView,
  type AgentsViewPage,
} from '@/lib/agents-views';
import { AgentsClient } from './agents-client';
import { AgentsListView } from './agents-list-view';
import { AgentsViewSelector } from './agents-view-selector';
import { AgentsWidgetRails } from './agents-widget-rails';
import { normalizeAgentsView } from './view-mode';

export function AgentsRoute() {
  const params = useSearchParams();
  const router = useRouter();
  const raw = params.get(AGENTS_VIEW_PARAM);
  const migrated = normalizeAgentsView(raw);
  const requested = canonicalAgentsViewKey(raw);
  const views = agentsPageViews();
  const pageRequested = isAgentsPageView(requested) ? requested : null;
  const active = resolveAgentsView(views, pageRequested);
  const activeKey = active?.key ?? 'list';

  // Local mirror so `pushState` (no Next navigation) still repaints the view
  // and the browser Back button can restore it via `popstate`.
  const [shown, setShown] = useState(activeKey);
  useEffect(() => { setShown(activeKey); }, [activeKey]);

  useEffect(() => {
    if (migrated === 'projects') {
      router.replace('/projects');
      return;
    }
    // Former names that still point at a page view (`canvas` → graph): rewrite
    // the address without adding a history step.
    if (raw !== null && requested !== null && raw !== requested && isAgentsPageView(requested)) {
      router.replace(agentsViewHref(agentsPageViews(), requested));
    }
  }, [migrated, raw, requested, router]);

  useEffect(() => {
    const onPop = () => {
      const key = canonicalAgentsViewKey(new URL(window.location.href).searchParams.get(AGENTS_VIEW_PARAM));
      const next = resolveAgentsView(agentsPageViews(), isAgentsPageView(key) ? key : null);
      setShown(next?.key ?? 'list');
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const select = useCallback((key: string) => {
    const pageViews = agentsPageViews();
    if (!pageViews.some((view) => view.key === key)) return;
    window.history.pushState(null, '', agentsViewHref(pageViews, key));
    setShown(isAgentsPageView(key) ? key : 'list');
  }, []);

  const page = useMemo<AgentsViewPage>(() => ({
    active: shown,
    views: views.map(({ key, label }) => ({ key, label, icon: null })),
    select,
  }), [shown, views, select]);

  // Migrated keys leave this route; until replace runs, paint nothing of the
  // agents body so Projects does not flash under the wrong chrome.
  const leaving = migrated === 'projects' || (requested !== null && MIGRATED_AGENTS_VIEWS.has(requested));

  return <div className="relative z-[1] h-[100dvh] overflow-hidden">
    <div className="fixed inset-x-0 top-0 z-[6]"><TopBar /></div>
    <PageIslandHost>
      <AgentsViewContext.Provider value={page}>
        {!leaving && (shown === 'graph' ? <AgentsClient /> : <AgentsListView />)}
        <AgentsWidgetRails />
        {!leaving && <AgentsViewSelector views={views} active={shown} onSelect={select} />}
      </AgentsViewContext.Provider>
    </PageIslandHost>
  </div>;
}
