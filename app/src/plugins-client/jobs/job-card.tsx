'use client';

/** One advert: what it is, why it fits, the catch, and what the person decided about it. */

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { t } from '@/lib/i18n';
import { formatRelativeTime } from '@/lib/intl';
import { NEXT_STATUSES, safeJobUrl, SOURCE_NAME, type Job, type JobSource, type JobStatus } from '@/lib/jobs';
import { cn } from '@/lib/utils';

export type JobChange = { status?: JobStatus; note?: string; appliedOn?: string | null };

function SourceLink({ source, url }: { source: JobSource; url: string }) {
  const href = safeJobUrl(url);
  return href
    ? <a href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline-offset-2 hover:underline">{t('jobsPage.openAt', { source: SOURCE_NAME[source] })}</a>
    : <span>{SOURCE_NAME[source]}</span>;
}

export function JobCard({ job, busy, onChange, highlighted = false }: {
  job: Job;
  busy: boolean;
  onChange: (job: Job, change: JobChange) => Promise<boolean>;
  highlighted?: boolean;
}) {
  const [note, setNote] = useState<string | null>(null);
  const facts = [
    job.company || t('jobsPage.companyUnknown'),
    job.location,
    t(`jobsPage.remote.${job.remote}`),
    job.workTime === 'unknown' ? '' : t(`jobsPage.workTime.${job.workTime}`),
    job.postedAt ? formatRelativeTime(job.postedAt) : '',
  ].filter(Boolean);

  return (
    <article className={cn('flex flex-col gap-2 rounded-xl px-4 py-3', highlighted ? 'bg-primary/5' : 'bg-card')}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="break-words text-[14px] font-medium">{job.title}</h3>
          <p className="break-words text-[12px] text-muted-foreground">{facts.join(' · ')}</p>
        </div>
        <span className="flex-none rounded-md bg-muted px-2 py-0.5 text-[12px] font-semibold tabular-nums" title={t('jobsPage.scoreHint')}>
          {job.score === null ? t('jobsPage.noScore') : t('jobsPage.score', { score: job.score })}
        </span>
      </div>
      {job.expired ? <p className="text-[12px] font-medium text-amber-600 dark:text-amber-400">{t('jobsPage.expired')}</p> : null}
      {job.fit ? <p className="break-words text-[13px]"><span className="font-medium">{t('jobsPage.fit')}</span> {job.fit}</p> : null}
      {job.drawback ? <p className="break-words text-[13px]"><span className="font-medium">{t('jobsPage.drawback')}</span> {job.drawback}</p> : null}
      {job.years !== null ? <p className="text-[12px] text-muted-foreground">{t('jobsPage.years', { count: job.years })}</p> : null}
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-[12px]">
        <SourceLink source={job.source} url={job.url} />
        {job.also.map((other) => <SourceLink key={other.id} source={other.source} url={other.url} />)}
        {job.also.length > 0 ? <span className="text-muted-foreground">{t('jobsPage.duplicateHint')}</span> : null}
      </p>
      {job.status === 'applied' || job.status === 'rejected' ? (
        <label className="flex flex-wrap items-center gap-2 text-[12px]">
          {t('jobsPage.appliedOn')}
          <Input
            type="date"
            className="h-8 w-auto text-[12px]"
            value={job.appliedOn ?? ''}
            disabled={busy}
            onChange={(e) => { void onChange(job, { appliedOn: e.target.value || null }); }}
          />
        </label>
      ) : null}
      {note !== null ? (
        <div className="flex flex-col gap-2">
          <Textarea aria-label={t('jobsPage.note')} rows={3} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
          <div className="flex gap-2">
            <Button size="sm" disabled={busy} onClick={() => { void onChange(job, { note }).then((ok) => { if (ok) setNote(null); }); }}>{t('common.save')}</Button>
            <Button size="sm" variant="ghost" onClick={() => setNote(null)}>{t('common.cancel')}</Button>
          </div>
        </div>
      ) : job.note ? <p className="whitespace-pre-wrap break-words rounded-lg bg-muted px-3 py-2 text-[12px]">{job.note}</p> : null}
      <div className="flex flex-wrap gap-2">
        {NEXT_STATUSES[job.status].map((status) => (
          <Button key={status} size="sm" variant="outline" disabled={busy} onClick={() => { void onChange(job, { status }); }}>
            {t(`jobsPage.action.${status}`)}
          </Button>
        ))}
        {note === null ? (
          <Button size="sm" variant="ghost" onClick={() => setNote(job.note)}>{job.note ? t('jobsPage.noteEdit') : t('jobsPage.noteAdd')}</Button>
        ) : null}
      </div>
    </article>
  );
}
