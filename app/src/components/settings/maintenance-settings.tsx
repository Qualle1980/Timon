'use client';

/**
 * Settings › System › Maintenance: person-only live update, publish and merge
 * for the Windows live install. Empty daemon settings leave the actions off.
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { confirmAction } from '@/components/confirm-dialog/confirm-dialog-context';
import { apiErrorMessage } from '@/lib/api-error';
import { t } from '@/lib/i18n';

type LiveUpdateStatus = {
  configured: boolean;
  platform: string;
  task: string | null;
  lastResult: { state: string; detail: string; from: string; to: string; at: string } | null;
};

type MaintenanceJob = {
  kind: 'publish' | 'merge';
  state: 'running' | 'ok' | 'failed';
  startedAt: string;
  endedAt: string | null;
  exitCode: number | null;
  lines: string[];
};

export function MaintenanceSettings(): ReactElement {
  const [live, setLive] = useState<LiveUpdateStatus | null>(null);
  const [job, setJob] = useState<MaintenanceJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [worktree, setWorktree] = useState('');
  const [pr, setPr] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);

  const loadLive = useCallback(async () => {
    try {
      const res = await fetch('/api/ui/maintenance/live-update', { cache: 'no-store' });
      if (!res.ok) return;
      setLive(await res.json() as LiveUpdateStatus);
    } catch { /* leave previous */ }
  }, []);

  const loadJob = useCallback(async () => {
    try {
      const res = await fetch('/api/ui/maintenance/jobs/latest', { cache: 'no-store' });
      if (!res.ok) return;
      const body = await res.json() as { job: MaintenanceJob | null };
      setJob(body.job);
    } catch { /* leave previous */ }
  }, []);

  useEffect(() => {
    void loadLive();
    void loadJob();
  }, [loadLive, loadJob]);

  useEffect(() => {
    if (job?.state !== 'running') return;
    const timer = setInterval(() => { void loadJob(); }, 2000);
    return () => clearInterval(timer);
  }, [job?.state, loadJob]);

  const runLiveUpdate = async () => {
    const ok = await confirmAction({
      title: t('maintenance.liveUpdate.confirmTitle'),
      description: t('maintenance.liveUpdate.confirmBody'),
      confirmLabel: t('maintenance.liveUpdate.action'),
    });
    if (!ok) return;
    setBusy(true);
    setAnswer(null);
    try {
      const res = await fetch('/api/ui/maintenance/live-update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(apiErrorMessage(body, t('maintenance.liveUpdate.failed')));
        return;
      }
      setAnswer(t('maintenance.liveUpdate.accepted'));
      toast.success(t('maintenance.liveUpdate.accepted'));
    } finally {
      setBusy(false);
      void loadLive();
    }
  };

  const runPublish = async () => {
    const ok = await confirmAction({
      title: t('maintenance.publish.confirmTitle'),
      description: t('maintenance.publish.confirmBody'),
      confirmLabel: t('maintenance.publish.action'),
    });
    if (!ok) return;
    setBusy(true);
    setAnswer(null);
    try {
      const res = await fetch('/api/ui/maintenance/publish', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ worktree: worktree.trim() }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(apiErrorMessage(body, t('maintenance.publish.failed')));
        return;
      }
      toast.success(t('maintenance.publish.accepted'));
      void loadJob();
    } finally {
      setBusy(false);
    }
  };

  const runMerge = async () => {
    const n = Number(pr);
    const ok = await confirmAction({
      title: t('maintenance.merge.confirmTitle', { pr: String(n) }),
      description: t('maintenance.merge.confirmBody'),
      confirmLabel: t('maintenance.merge.action'),
    });
    if (!ok) return;
    setBusy(true);
    setAnswer(null);
    try {
      const res = await fetch('/api/ui/maintenance/merge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pr: n }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(apiErrorMessage(body, t('maintenance.merge.failed')));
        return;
      }
      toast.success(t('maintenance.merge.accepted'));
      void loadJob();
    } finally {
      setBusy(false);
    }
  };

  const last = live?.lastResult;

  return (
    <section className="flex max-w-3xl flex-col gap-8" data-testid="maintenance-settings">
      <div>
        <h3 className="text-base font-medium">{t('maintenance.title')}</h3>
        <p className="mt-2 text-sm text-muted-foreground">{t('maintenance.description')}</p>
      </div>

      <div className="space-y-3">
        <h4 className="text-sm font-medium">{t('maintenance.liveUpdate.title')}</h4>
        <p className="text-sm text-muted-foreground">{t('maintenance.liveUpdate.description')}</p>
        {last ? (
          <p className="text-sm" data-testid="maintenance-live-result">
            {t('maintenance.liveUpdate.lastResult', {
              state: last.state,
              from: last.from,
              to: last.to,
              at: last.at,
              detail: last.detail,
            })}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">{t('maintenance.liveUpdate.noResult')}</p>
        )}
        <Button
          type="button"
          disabled={busy || live?.configured !== true}
          onClick={() => { void runLiveUpdate(); }}
          data-testid="maintenance-live-update"
        >
          {busy ? <Loader2 className="mr-2 size-4 animate-spin" aria-hidden /> : null}
          {t('maintenance.liveUpdate.action')}
        </Button>
        {live && !live.configured && (
          <p className="text-sm text-muted-foreground">{t('maintenance.liveUpdate.notConfigured')}</p>
        )}
      </div>

      <div className="space-y-3">
        <h4 className="text-sm font-medium">{t('maintenance.publish.title')}</h4>
        <p className="text-sm text-muted-foreground">{t('maintenance.publish.description')}</p>
        <label className="block text-sm">
          {t('maintenance.publish.worktree')}
          <input
            value={worktree}
            onChange={(e) => setWorktree(e.target.value)}
            disabled={busy}
            spellCheck={false}
            autoComplete="off"
            placeholder="D:\wt\timon-…" /* i18n-exempt: sample Windows path */
            className="mt-2 block h-9 w-full rounded-md border border-border bg-background px-3"
            data-testid="maintenance-worktree"
          />
        </label>
        <Button
          type="button"
          disabled={busy || !worktree.trim()}
          onClick={() => { void runPublish(); }}
          data-testid="maintenance-publish"
        >
          {t('maintenance.publish.action')}
        </Button>
      </div>

      <div className="space-y-3">
        <h4 className="text-sm font-medium">{t('maintenance.merge.title')}</h4>
        <p className="text-sm text-muted-foreground">{t('maintenance.merge.description')}</p>
        <label className="block text-sm">
          {t('maintenance.merge.pr')}
          <input
            value={pr}
            onChange={(e) => setPr(e.target.value.replace(/[^\d]/g, ''))}
            disabled={busy}
            inputMode="numeric"
            className="mt-2 block h-9 w-40 rounded-md border border-border bg-background px-3"
            data-testid="maintenance-pr"
          />
        </label>
        <Button
          type="button"
          disabled={busy || !pr || Number(pr) < 1}
          onClick={() => { void runMerge(); }}
          data-testid="maintenance-merge"
        >
          {t('maintenance.merge.action')}
        </Button>
      </div>

      {answer && <p className="text-sm" role="status" data-testid="maintenance-answer">{answer}</p>}

      {job && (
        <div className="space-y-2" data-testid="maintenance-job">
          <h4 className="text-sm font-medium">{t('maintenance.job.title')}</h4>
          <p className="text-sm text-muted-foreground">
            {t('maintenance.job.status', {
              kind: job.kind,
              state: job.state,
              code: job.exitCode === null ? '—' : String(job.exitCode),
            })}
          </p>
          <pre /* code-font: job log lines */ className="max-h-64 overflow-auto rounded-md bg-muted/50 p-3 text-xs whitespace-pre-wrap break-all">
            {job.lines.join('\n') || t('maintenance.job.empty')}
          </pre>
        </div>
      )}
    </section>
  );
}
