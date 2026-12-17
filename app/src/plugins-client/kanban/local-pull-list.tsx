'use client';

/**
 * The open pull requests of a project that merges its jobs locally, under the local-mode sentence of the
 * Pull requests tab: number, title, draft mark and a link to GitHub, nothing else. Read only on purpose:
 * no review, no merge, no menu. The daemon lists them from the project folder's GitHub remote
 * (`GET /api/projects/:slug/local-pull-requests`); when it cannot (no `gh` sign-in), the reason is shown
 * instead. A project without a GitHub remote has nothing to list: nothing is shown. Without `projects:manage` the daemon refuses and nothing is shown at all.
 */

import { useEffect, useState, type ReactElement } from 'react';
import { apiErrorMessage } from '@/lib/api-error';
import { t } from '@/lib/i18n';

export type LocalPull = { number: number; title: string; url: string; isDraft: boolean };

type State =
  | { kind: 'ready'; pulls: LocalPull[] }
  | { kind: 'failed'; reason: string }
  | { kind: 'hidden' };

const path = (project: string) => `/api/ui/projects/${encodeURIComponent(project)}/local-pull-requests`;

/** Keeps only what a row shows, and only a link to github.com over https: the title and address are the author's data. */
export function readLocalPulls(body: unknown): LocalPull[] | null {
  const list = (body as { pulls?: unknown } | null)?.pulls;
  if (!Array.isArray(list)) return null;
  const out: LocalPull[] = [];
  for (const raw of list) {
    const p = raw as Partial<LocalPull> | null;
    if (!p || typeof p.number !== 'number' || typeof p.title !== 'string' || typeof p.url !== 'string') continue;
    try {
      const u = new URL(p.url);
      if (u.protocol !== 'https:' || u.hostname !== 'github.com') continue;
    } catch { continue; }
    out.push({ number: p.number, title: p.title, url: p.url, isDraft: p.isDraft === true });
  }
  return out;
}

export function LocalPullList({ project }: { project: string }): ReactElement | null {
  const [state, setState] = useState<{ project: string; value: State } | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      let value: State;
      try {
        const res = await fetch(path(project), { cache: 'no-store' });
        const body: unknown = await res.json().catch(() => null);
        const code = (body as { code?: unknown } | null)?.code;
        if (res.status === 401 || res.status === 403 || code === 'pr_repository_unknown') value = { kind: 'hidden' };
        else if (!res.ok) value = { kind: 'failed', reason: apiErrorMessage(body, { status: res.status }) };
        else {
          const pulls = readLocalPulls(body);
          value = pulls ? { kind: 'ready', pulls } : { kind: 'hidden' };
        }
      } catch {
        value = { kind: 'hidden' };
      }
      if (alive) setState({ project, value });
    })();
    return () => { alive = false; };
  }, [project]);

  const current = state && state.project === project ? state.value : null;
  if (!current || current.kind === 'hidden') return null;
  if (current.kind === 'failed') {
    return <p data-local-pulls-failed="" className="px-1 pb-2 text-xs text-muted-foreground">{t('pullRequests.localList.failed', { reason: current.reason })}</p>;
  }
  if (current.pulls.length === 0) return null;
  return (
    <div data-local-pulls={project} className="flex flex-col gap-1 px-1 pb-2">
      <p className="text-xs text-muted-foreground">{t('pullRequests.localList.hint')}</p>
      <ul className="flex flex-col gap-0.5">
        {current.pulls.map((pull) => (
          <li key={pull.number} className="min-w-0">
            <a
              href={pull.url}
              target="_blank"
              rel="noopener noreferrer"
              title={t('pullRequests.localList.open', { number: pull.number, title: pull.title })}
              className="flex min-w-0 items-baseline gap-2 rounded px-1 py-0.5 text-xs hover:bg-muted"
            >
              <span className="shrink-0 text-muted-foreground">#{pull.number}</span>
              <span className="min-w-0 flex-1 truncate">{pull.title}</span>
              {pull.isDraft && <span className="shrink-0 text-muted-foreground">{t('pullRequests.localList.draft')}</span>}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
