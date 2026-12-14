'use client';

/**
 * The views of the Agents page (`/agents`): which exist, which an address
 * names, and which one the page opens on when the address names none.
 *
 * Upstream (ai-timon/timon) drives this from the `agents.view` slot with
 * `view: { label, icon, order }` registration metadata. This fork already
 * split Projects and Company onto their own routes, and its slot registry
 * has no `view` metadata yet — so the page's own views (`list`, `graph`) are
 * declared here. Old `?view=projects` / `grid` links still redirect away
 * (`view-mode.ts`); `canvas` is the former name of the constellation and
 * resolves to `graph`.
 */
import type { ComponentType } from 'react';
import { createContext, useContext } from 'react';
import { List, Network, type LucideIcon } from 'lucide-react';
import { t } from '@/lib/i18n';

export const AGENTS_VIEW_SLOT = 'agents.view';
export const AGENTS_ROUTE = '/agents';
export const AGENTS_VIEW_PARAM = 'view';

/** A key travels in the address: lowercase letters, digits, `.`, `_`, `:`, `-`. */
const VIEW_KEY_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;

/** The two views this page paints itself. */
export type AgentsPageViewKey = 'list' | 'graph';

export type AgentsViewEntry = {
  key: AgentsPageViewKey;
  label: string;
  Icon: LucideIcon;
  isDefault: boolean;
  /** Reserved for a slot-driven Component; the route mounts known keys itself. */
  Component: ComponentType | null;
};

/** What `useAgentsView()` hands a view: no component. */
export type AgentsViewInfo = { key: string; label: string; icon: string | null };

export type AgentsViewPage = {
  active: string;
  views: readonly AgentsViewInfo[];
  select(key: string): void;
};

/**
 * Former names that still resolve: `grid` / `workspaces` → projects (redirect),
 * `canvas` → graph (the constellation).
 */
const FORMER_KEYS: Readonly<Record<string, string>> = {
  grid: 'projects',
  workspaces: 'projects',
  canvas: 'graph',
};

/** Keys that leave `/agents` for another route. */
export const MIGRATED_AGENTS_VIEWS = new Set(['projects']);

/** The key a `?view=` value names today, or `null` when it names nothing usable. */
export function canonicalAgentsViewKey(value: string | null | undefined): string | null {
  if (!value) return null;
  const key = FORMER_KEYS[value] ?? value;
  return VIEW_KEY_RE.test(key) ? key : null;
}

export function isAgentsPageView(value: string | null | undefined): value is AgentsPageViewKey {
  return value === 'list' || value === 'graph';
}

/** The product's views of `/agents`, in selector order. Default is the list. */
export function agentsPageViews(): AgentsViewEntry[] {
  return [
    {
      key: 'list',
      label: t('agentsViews.list'),
      Icon: List,
      isDefault: true,
      Component: null,
    },
    {
      key: 'graph',
      label: t('agentsViews.graph'),
      Icon: Network,
      isDefault: false,
      Component: null,
    },
  ];
}

/** The view an address asks for, or the default when it names none that exists. */
export function resolveAgentsView(
  views: readonly AgentsViewEntry[],
  requested: string | null,
): AgentsViewEntry | null {
  return views.find((view) => view.key === requested) ?? views.find((view) => view.isDefault) ?? null;
}

/** Address of a view: the bare route for the default, so `/agents` stays canonical. */
export function agentsViewHref(views: readonly AgentsViewEntry[], key: string): string {
  const view = views.find((candidate) => candidate.key === key);
  if (!view || view.isDefault) return AGENTS_ROUTE;
  return `${AGENTS_ROUTE}?${AGENTS_VIEW_PARAM}=${encodeURIComponent(view.key)}`;
}

export const AgentsViewContext = createContext<AgentsViewPage | null>(null);

/** The Agents page a view is painted in, or `null` outside the page. */
export function useAgentsView(): AgentsViewPage | null {
  return useContext(AgentsViewContext);
}
