/**
 * Views that `/agents` used to hold and that now live on another route.
 * Kept for ONE purpose: translating an old link into the route that serves
 * it today. `grid` was renamed `projects` before the split, so both spellings
 * must resolve. The page's own views (`list`, `graph`) are in `lib/agents-views.ts`.
 */
export type MigratedAgentsView = 'projects' | 'company';

export function isMigratedAgentsView(value: string | null | undefined): value is MigratedAgentsView {
  return value === 'projects' || value === 'company';
}

export function normalizeAgentsView(value: string | null | undefined): MigratedAgentsView | null {
  if (value === 'grid' || value === 'workspaces') return 'projects';
  return isMigratedAgentsView(value) ? value : null;
}
