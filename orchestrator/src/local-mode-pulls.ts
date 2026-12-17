/**
 * The open pull requests of a project that lands its jobs locally, READ ONLY.
 *
 * A project in local mode has no pull-request setting, so `projectRepository` (external-pr-review.ts)
 * refuses every route that acts on a pull request: the list with its reviews, a diff, a review, a page,
 * a branch update. That stays. This is one narrow function beside it: when the project's git folder has a
 * github.com remote, the open pull requests of that repository are listed, with nothing that could act
 * on them. Its answer carries no review state and no gesture, only what GitHub says about each.
 *
 * The remote is read from git as `project-auto-pr.ts` does. A folder with no GitHub remote, or a `gh` that
 * is not signed in, gives a refusal with its reason; the caller shows it next to the local-mode sentence.
 */
import { githubForge, type ForgeReader } from './host/forge.js';
import { dbApi } from './db.js';
import { githubRemoteOf } from './project-auto-pr.js';
import { readProjectIntegration } from './project-integration.js';
import type { ExternalPrRefusal } from './external-pr-review.js';
import type { ExecResult } from './host/types.js';

/** What a list row shows: no author, no label, no branch state, nothing to act on. */
export type LocalModePull = { number: number; title: string; url: string; isDraft: boolean; updatedAt: string };

export type LocalModePullsOutcome = { ok: true; repo: string; pulls: LocalModePull[] } | ExternalPrRefusal;

export type LocalModePullsDeps = {
  /** Stands in for `gh` in tests: nothing in the suite reaches GitHub. */
  forge?: (configDir: string | null) => Pick<ForgeReader, 'listOpenPullRequests'>;
  /** Stands in for the daemon's git (`git -C <cwd> …`) in tests. */
  git?: (cwd: string, args: string[]) => Promise<ExecResult>;
};

const refuse = (status: number, code: ExternalPrRefusal['code'], reason: string): ExternalPrRefusal =>
  ({ ok: false, status, code, reason });

/** Only an https address on github.com is offered as a link: the title and url are the author's data. */
function githubLink(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'github.com' ? u.href : null;
  } catch {
    return null;
  }
}

export async function listLocalModePulls(slug: string, deps: LocalModePullsDeps = {}): Promise<LocalModePullsOutcome> {
  const row = dbApi.getProjectRow(slug);
  if (!row) return refuse(404, 'project_not_found', `project not found: "${slug}"`);
  const read = readProjectIntegration(slug);
  if (read.invalid) return refuse(409, 'integration_invalid', `the stored integration setting is invalid: ${read.invalid}`);
  // A project on pull requests has the full list (external-pr-review.ts), with its own account rules.
  if (read.integration.mode === 'pr') return refuse(409, 'integration_invalid', 'this project lands its jobs through pull requests: use its own list');
  if (!row.cwd) return refuse(409, 'pr_repository_unknown', 'the project has no folder, so no GitHub remote');
  const found = await githubRemoteOf(row.cwd, deps.git);
  if (!found) return refuse(409, 'pr_repository_unknown', 'the project folder has no GitHub remote');
  const forge = (deps.forge ?? ((dir) => githubForge(dir)))(null);
  const out = await forge.listOpenPullRequests(found.repo);
  if (!out.ok) return refuse(502, 'forge_read_failed', out.reason);
  const pulls: LocalModePull[] = [];
  for (const p of out.pulls) {
    const url = githubLink(p.url);
    if (url) pulls.push({ number: p.number, title: p.title, url, isDraft: p.isDraft, updatedAt: p.updatedAt });
  }
  return { ok: true, repo: found.repo, pulls };
}
