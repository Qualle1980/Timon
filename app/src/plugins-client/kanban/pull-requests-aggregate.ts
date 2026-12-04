/**
 * Pull requests of several projects, for the `/general` board's "All
 * projects" choice. Each per-project call already carries CI and review
 * state; this only merges the lists and caps how many projects are asked.
 */

import type { PullRequestItem, PullRequestList } from './pull-requests-model';

/** Most projects the widget will ask in one pass when the board shows all. */
export const PULL_REQUESTS_ALL_CAP = 10;

export type AggregatedPull = PullRequestItem & {
  /** The project this pull request belongs to. */
  project: string;
  /** The forge repo of that project, when the daemon sent one. */
  repo: string | null;
};

export type ProjectPullAnswer = {
  slug: string;
  list: PullRequestList | null;
  error?: string;
};

/** Newest activity first; same stamp keeps project then number stable. */
export function sortAggregatedPulls(pulls: readonly AggregatedPull[]): AggregatedPull[] {
  return [...pulls].sort((a, b) => {
    const byTime = (b.updatedAt || '').localeCompare(a.updatedAt || '');
    if (byTime !== 0) return byTime;
    const byProject = a.project.localeCompare(b.project);
    if (byProject !== 0) return byProject;
    return b.number - a.number;
  });
}

/** Flattens per-project answers into one list, each row tagged with its project. */
export function aggregatePullAnswers(answers: readonly ProjectPullAnswer[]): AggregatedPull[] {
  const rows: AggregatedPull[] = [];
  for (const answer of answers) {
    if (!answer.list) continue;
    for (const pull of answer.list.pulls) {
      rows.push({ ...pull, project: answer.slug, repo: answer.list.repo || null });
    }
  }
  return sortAggregatedPulls(rows);
}

/** The slugs to ask, in the order given, capped. */
export function projectsForPullAggregation(slugs: readonly string[], cap = PULL_REQUESTS_ALL_CAP): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const slug of slugs) {
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
    if (out.length >= cap) break;
  }
  return out;
}
