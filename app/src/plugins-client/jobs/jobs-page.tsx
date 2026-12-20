'use client';

/**
 * The job search: the few new adverts that really fit first, then everything by status, and the search profile.
 * The page applies nowhere. Titles, firms and reasons are foreign text and only ever painted as text.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { responseErrorMessage } from '@/lib/api-error';
import { t } from '@/lib/i18n';
import { formatRelativeTime } from '@/lib/intl';
import { bestNotice, JOB_STATUSES, noPointsReason, sourceLine, type Job, type JobsReply, type JobStatus } from '@/lib/jobs';
import { cn } from '@/lib/utils';
import { JobCard, type JobChange } from './job-card';
import { ProfileForm } from './profile-form';

const PAGE_SIZE = 25;
const POLL_MS = 4_000;

function LastRun({ reply }: { reply: JobsReply }) {
  const run = reply.lastRun;
  if (reply.running) return <p className="text-[12px] text-muted-foreground">{t('jobsPage.searching')}</p>;
  if (!run) return <p className="text-[12px] text-muted-foreground">{t('jobsPage.neverRun')}</p>;
  const problems = (run.result?.sources ?? []).some((s) => s.state === 'failed' || s.state === 'partial');
  return (
    <div className="text-[12px] text-muted-foreground">
      <p>
        {t('jobsPage.lastRun', { when: formatRelativeTime(run.startedAt), count: run.result?.added ?? 0 })}
        {run.state === 'stopped' ? ` ${t('jobsPage.runStopped')}` : null}
        {run.result?.deferred ? ` ${t('jobsPage.deferred', { count: run.result.deferred })}` : null}
      </p>
      <ul className={cn('mt-0.5 flex flex-wrap gap-x-4', problems && 'text-amber-600 dark:text-amber-400')}>
        {(run.result?.sources ?? []).map((source) => <li key={source.id}>{sourceLine(source)}</li>)}
      </ul>
    </div>
  );
}

export function JobsPage() {
  const [reply, setReply] = useState<JobsReply | null>(null);
  const [failed, setFailed] = useState(false);
  const [tab, setTab] = useState<JobStatus>('new');
  const [shown, setShown] = useState(PAGE_SIZE);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/ui/jobs', { cache: 'no-store' });
      if (!res.ok) { setFailed(true); return; }
      setReply((await res.json()) as JobsReply);
      setFailed(false);
    } catch { setFailed(true); }
  }, []);

  useEffect(() => { void load(); }, [load]);
  const running = reply?.running ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => { void load(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  /** True when the daemon took it; the page then shows what is stored, never a guess. */
  const send = useCallback(async (method: string, path: string, body: unknown): Promise<boolean> => {
    setBusy(true);
    try {
      const res = await fetch(`/api/ui/jobs${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) { toast.error(await responseErrorMessage(res)); return false; }
      await load();
      return true;
    } catch {
      toast.error(t('jobsPage.unreachable'));
      return false;
    } finally { setBusy(false); }
  }, [load]);

  const change = useCallback((job: Job, next: JobChange) => send('PATCH', `/${job.id}`, next), [send]);

  if (!reply) {
    return <p className="p-6 text-center text-[13px] text-muted-foreground">{failed ? t('jobsPage.unreachable') : t('common.loading')}</p>;
  }

  const notice = bestNotice(reply);
  const noPoints = noPointsReason(reply);
  const byStatus = (status: JobStatus): Job[] => reply.jobs.filter((job) => job.status === status);
  const list = byStatus(tab);

  return (
    <div className="h-full min-h-0 overflow-auto bg-background">
      <div className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-5">
        <header className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="mr-auto text-base font-semibold">{t('jobsPage.title')}</h1>
            <Button size="sm" variant="outline" aria-expanded={editing} onClick={() => setEditing((open) => !open)}>
              {t('jobsPage.profile.title')}
            </Button>
            <Button size="sm" disabled={busy || running} onClick={() => { void send('POST', '/search', {}); }}>
              {running ? t('jobsPage.searchingShort') : t('jobsPage.searchNow')}
            </Button>
          </div>
          <LastRun reply={reply} />
          {failed ? <p className="text-[12px] text-destructive">{t('jobsPage.unreachable')}</p> : null}
          {!reply.profile.enabled ? <p className="rounded-lg bg-muted px-3 py-2 text-[12px]">{t('jobsPage.off')}</p> : null}
          {noPoints ? <p className="rounded-lg bg-muted px-3 py-2 text-[12px]">{t(`jobsPage.noPoints.${noPoints}`)}</p> : null}
        </header>

        {editing ? (
          <ProfileForm
            profile={reply.profile}
            busy={busy}
            onSave={async (profile) => { if (await send('PUT', '/profile', profile)) { toast.success(t('jobsPage.profile.saved')); setEditing(false); } }}
            onCancel={() => setEditing(false)}
          />
        ) : null}

        <section aria-labelledby="jobs-best" className="flex flex-col gap-3">
          <h2 id="jobs-best" className="text-sm font-semibold">{t('jobsPage.best.title')}</h2>
          {notice ? <p className="rounded-xl bg-card px-4 py-3 text-[13px] text-muted-foreground">{t(`jobsPage.best.${notice}`)}</p> : null}
          {reply.best.map((job) => <JobCard key={job.id} job={job} busy={busy} onChange={change} highlighted />)}
        </section>

        <section aria-labelledby="jobs-all" className="flex flex-col gap-3">
          <h2 id="jobs-all" className="text-sm font-semibold">{t('jobsPage.all')}</h2>
          <div role="tablist" aria-labelledby="jobs-all" className="flex flex-wrap gap-1">
            {JOB_STATUSES.map((status) => (
              <button
                key={status}
                type="button"
                role="tab"
                aria-selected={tab === status}
                onClick={() => { setTab(status); setShown(PAGE_SIZE); }}
                className={cn(
                  'rounded-md px-2.5 py-1.5 text-[12px] font-medium transition-colors',
                  tab === status ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                )}
              >
                {t(`jobsPage.status.${status}`)} <span className="tabular-nums">{byStatus(status).length}</span>
              </button>
            ))}
          </div>
          {list.length === 0 ? <p className="text-[13px] text-muted-foreground">{t('jobsPage.empty')}</p> : null}
          {list.slice(0, shown).map((job) => <JobCard key={job.id} job={job} busy={busy} onChange={change} />)}
          {list.length > shown ? (
            <Button size="sm" variant="ghost" className="self-center" onClick={() => setShown((n) => n + PAGE_SIZE)}>
              {t('jobsPage.more', { count: list.length - shown })}
            </Button>
          ) : null}
        </section>
      </div>
    </div>
  );
}
