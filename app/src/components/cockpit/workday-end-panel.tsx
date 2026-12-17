'use client';

/**
 * End-of-workday (Feierabend) surface: header button, confirm dialog with
 * probe checkbox, calm progress panel, countdown, and morning report card.
 */
import { useCallback, useEffect, useId, useState, type ReactElement } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { responseErrorMessage } from '@/lib/api-error';
import { t } from '@/lib/i18n';
import { formatDate, formatTime } from '@/lib/intl';
import { useMe } from '@/hooks/use-me';
import {
  adviserEntries,
  adviserSummaryParts,
  countdownSeconds,
  formatDuration,
  orderReportSteps,
  panelRun,
  reportDay,
  runDurationMs,
  shouldShowMorningReport,
  stepCountLabel,
  stepReasons,
  unsavedSummary,
  type WorkdayEndStatus,
  type WorkdayRun,
  type WorkdayStep,
  type WorkdayStepId,
} from '@/lib/workday-end';

const POLL_MS = 2_000;

/**
 * The box never grows past the window: it keeps a gap to the bottom edge, and at the top the
 * same plus the desktop title bar. Title and button stay put; only the step list scrolls.
 */
const BOX_CLASS = 'fixed inset-x-4 bottom-4 mx-auto flex max-h-[calc(100dvh-5rem)] max-w-lg flex-col rounded-2xl border border-primary/60 bg-card p-4 shadow-lg sm:inset-x-auto sm:right-4';
const LIST_CLASS = 'min-h-0 flex-1 overflow-y-auto';
const HEAD_CLASS = 'mb-2 flex shrink-0 items-center justify-between gap-3';

const STEP_LABEL: Record<WorkdayStepId, string> = {
  missions: 'maintenance.workdayEnd.steps.missions',
  judge: 'maintenance.workdayEnd.steps.judge',
  cleanup: 'maintenance.workdayEnd.steps.cleanup',
  'cli-update': 'maintenance.workdayEnd.steps.cliUpdate',
  'note-links': 'maintenance.workdayEnd.steps.noteLinks',
  unsaved: 'maintenance.workdayEnd.steps.unsaved',
  news: 'maintenance.workdayEnd.steps.news',
  memory: 'maintenance.workdayEnd.steps.memory',
  dream: 'maintenance.workdayEnd.steps.dream',
  adviser: 'maintenance.workdayEnd.steps.adviser',
  backup: 'maintenance.workdayEnd.steps.backup',
  'backup-check': 'maintenance.workdayEnd.steps.backupCheck',
};

const STATE_LABEL: Record<WorkdayStep['state'], string> = {
  waiting: 'maintenance.workdayEnd.stepState.waiting',
  running: 'maintenance.workdayEnd.stepState.running',
  done: 'maintenance.workdayEnd.stepState.done',
  failed: 'maintenance.workdayEnd.stepState.failed',
  skipped: 'maintenance.workdayEnd.stepState.skipped',
  timeout: 'maintenance.workdayEnd.stepState.timeout',
};

async function fetchStatus(): Promise<WorkdayEndStatus | null> {
  try {
    const res = await fetch('/api/ui/workday-end', { cache: 'no-store' });
    if (!res.ok) return null;
    return (await res.json()) as WorkdayEndStatus;
  } catch {
    return null;
  }
}

/** One line per project that is not saved yet; a project that could not be read says so, it is never "saved". */
function unsavedLines(step: WorkdayStep): string[] {
  return (step.result?.unsaved?.projects ?? []).map((p) => {
    if (p.state === 'unreadable') return t('maintenance.workdayEnd.unsavedLine.unreadable', { slug: p.slug });
    if (p.noRemote) return t('maintenance.workdayEnd.unsavedLine.noRemote', { slug: p.slug, files: p.uncommitted });
    return t('maintenance.workdayEnd.unsavedLine.work', { slug: p.slug, files: p.uncommitted, commits: p.unpushed ?? 0 });
  });
}

/**
 * The projects behind the "unsaved" step: folded, so a long list does not push the rest of the
 * box out of the window. The box asks again every 2 s; the open state lives here, in a row that
 * stays mounted, so it survives that.
 */
function UnsavedDetails({ step }: { step: WorkdayStep }): ReactElement | null {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const summary = unsavedSummary(step);
  if (!summary) return null;
  const label = open
    ? t('maintenance.workdayEnd.unsavedHide')
    : summary.unreadable > 0
      ? t('maintenance.workdayEnd.unsavedShowUnreadable', { count: summary.total, unreadable: summary.unreadable })
      : t('maintenance.workdayEnd.unsavedShow', { count: summary.total });
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((v) => !v)}
        className="-ml-1 rounded px-1 text-xs text-foreground/80 underline-offset-2 hover:underline"
        data-testid="workday-unsaved-toggle"
      >
        {label}
      </button>
      {open ? (
        <div id={listId}>
          {unsavedLines(step).map((line, i) => (
            <div key={i} className="text-xs text-muted-foreground" data-testid="workday-unsaved-line">{line}</div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * What the adviser decided: one line with the figures, and the decisions with their reasons folded
 * behind it, as the unsaved projects are. A run stored before the adviser existed has neither.
 */
function AdviserDetails({ step }: { step: WorkdayStep }): ReactElement | null {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const parts = adviserSummaryParts(step);
  const entries = adviserEntries(step);
  const waiting = step.result?.adviser?.waitingRules ?? 0;
  if (!step.result?.adviser) return null;
  return (
    <div>
      <div className="text-xs text-foreground/90" data-testid="workday-adviser-summary">
        {parts.length === 0
          ? t('maintenance.workdayEnd.adviser.summary.nothing')
          : parts.map((p) => t(`maintenance.workdayEnd.adviser.summary.${p.key}`, { count: p.count })).join(', ')}
      </div>
      {waiting > 0 ? (
        <div className="text-xs text-muted-foreground">{t('maintenance.workdayEnd.adviser.waiting', { count: waiting })}</div>
      ) : null}
      {entries.length > 0 ? (
        <>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={listId}
            onClick={() => setOpen((v) => !v)}
            className="-ml-1 rounded px-1 text-xs text-foreground/80 underline-offset-2 hover:underline"
            data-testid="workday-adviser-toggle"
          >
            {open ? t('maintenance.workdayEnd.adviser.hide') : t('maintenance.workdayEnd.adviser.show', { count: entries.length })}
          </button>
          {open ? (
            <div id={listId}>
              {entries.map((e, i) => (
                <div key={i} className="py-0.5 text-xs text-muted-foreground" data-testid="workday-adviser-entry">
                  <span className="text-foreground/80">
                    {t(`maintenance.workdayEnd.adviser.kind.${e.kind}`)} · {t(`maintenance.workdayEnd.adviser.decision.${e.decision}`)}
                  </span>
                  {': '}
                  <span className="break-words">{e.label}</span>
                  {e.reason ? <span className="break-words"> ({e.reason})</span> : null}
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function StepRow({ step }: { step: WorkdayStep }): ReactElement {
  const counts = stepCountLabel(step);
  const reasons = stepReasons(step);
  // The daemon's own English detail is only a hint on a step that went wrong, never printed in the UI.
  const raw = (step.state === 'failed' || step.state === 'timeout') && step.detail ? step.detail : undefined;
  return (
    <div className="flex items-start justify-between gap-3 py-1.5" data-testid={`workday-step-${step.id}`} title={raw}>
      <div className="min-w-0">
        <div className="text-sm font-medium">{t(STEP_LABEL[step.id])}</div>
        {reasons.map((reason) => (
          <div key={reason.key} className="text-xs text-muted-foreground">
            {t(`maintenance.workdayEnd.reasons.${reason.key}`, reason.vars)}
          </div>
        ))}
        {step.id === 'unsaved' ? <UnsavedDetails step={step} /> : null}
        {step.id === 'adviser' ? <AdviserDetails step={step} /> : null}
      </div>
      <div className="shrink-0 text-right text-sm text-muted-foreground">
        <div>{t(STATE_LABEL[step.state])}</div>
        {counts ? (
          <div data-testid={`workday-step-count-${step.id}`}>
            {t('maintenance.workdayEnd.count', { done: counts.done, total: counts.total })}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function WorkdayEndControls(): ReactElement | null {
  const me = useMe();
  const [status, setStatus] = useState<WorkdayEndStatus | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [probe, setProbe] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const refresh = useCallback(async () => {
    const next = await fetchStatus();
    if (next) setStatus(next);
  }, []);

  useEffect(() => {
    if (!me?.user?.is_superadmin) return;
    void refresh();
  }, [me?.user?.is_superadmin, refresh]);

  useEffect(() => {
    if (!status?.configured) return;
    const active = panelRun(status) !== null;
    if (!active && !shouldShowMorningReport(status.last)) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      void refresh();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [status, refresh]);

  if (!me?.user?.is_superadmin) return null;
  if (!status?.configured) return null;

  // The run being shown: ours, or an earlier one whose guard still counts down and can be stopped.
  const current = panelRun(status);
  const active = current !== null;
  const guard = status.guard;
  const inCountdown = active && guard?.state === 'countdown' && guard.runId === current?.id;
  const seconds = inCountdown ? countdownSeconds(guard?.shutdownAt, now) : null;
  const showReport = !active && shouldShowMorningReport(status.last, now);

  async function start(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/ui/workday-end', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ probe }),
      });
      if (res.ok) {
        setConfirmOpen(false);
        setProbe(false);
        await refresh();
      } else {
        setError(await responseErrorMessage(res));
      }
    } catch {
      setError(t('apiErrors.unknown'));
    } finally {
      setBusy(false);
    }
  }

  async function cancel(): Promise<void> {
    setBusy(true);
    try {
      await fetch('/api/ui/workday-end/cancel', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function dismiss(run: WorkdayRun): Promise<void> {
    await fetch('/api/ui/workday-end/dismiss-report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: run.id }),
    });
    await refresh();
  }

  return (
    <div className="flex shrink-0 items-center gap-2 px-2 md:px-3" data-testid="workday-end-controls">
      {!active ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => { setError(null); setConfirmOpen(true); }}
          data-testid="workday-end-button"
        >
          {t('maintenance.workdayEnd.button')}
        </Button>
      ) : null}

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="max-w-md" data-testid="workday-end-confirm">
          <DialogHeader>
            <DialogTitle>{t('maintenance.workdayEnd.confirmTitle')}</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2 text-left text-sm text-muted-foreground">
                <p>{t('maintenance.workdayEnd.confirmBody')}</p>
                <p>{t('maintenance.workdayEnd.confirmPowerOff')}</p>
                <p>{t('maintenance.workdayEnd.confirmUnsaved')}</p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <label className="flex items-center gap-2 text-sm" data-testid="workday-end-probe">
            <input
              type="checkbox"
              className="size-4 accent-primary"
              checked={probe}
              onChange={(ev) => setProbe(ev.target.checked)}
            />
            <span>{t('maintenance.workdayEnd.probe')}</span>
          </label>
          {error ? (
            <p className="text-sm text-destructive" role="alert" data-testid="workday-end-error">{error}</p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setConfirmOpen(false)}>
              {t('maintenance.workdayEnd.cancel')}
            </Button>
            <Button type="button" disabled={busy} onClick={() => { void start(); }} data-testid="workday-end-confirm-go">
              {t('maintenance.workdayEnd.confirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {active && current ? (
        <div
          className={`${BOX_CLASS} z-40`}
          data-testid="workday-end-panel"
          role="status"
          aria-live="polite"
        >
          <div className={HEAD_CLASS}>
            <h2 className="text-base font-medium">
              {inCountdown
                ? t(current.probe ? 'maintenance.workdayEnd.countdownTrialTitle' : 'maintenance.workdayEnd.countdownTitle')
                : t('maintenance.workdayEnd.runningTitle')}
            </h2>
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => { void cancel(); }} data-testid="workday-end-cancel">
              {t('maintenance.workdayEnd.cancel')}
            </Button>
          </div>
          <div className={LIST_CLASS} data-testid="workday-end-scroll">
          {inCountdown && seconds != null ? (
            <div className="py-6 text-center" data-testid="workday-end-countdown">
              <div className="text-5xl font-medium tabular-nums">{seconds}</div>
              <p className="mt-2 text-sm text-muted-foreground">{t(current.probe ? 'maintenance.workdayEnd.countdownTrialHint' : 'maintenance.workdayEnd.countdownHint')}</p>
            </div>
          ) : (
            <div className="divide-none">
              {current.steps.map((step) => (
                <StepRow key={step.id} step={step} />
              ))}
            </div>
          )}
          {current.probe && !inCountdown ? (
            <p className="mt-2 text-xs text-muted-foreground">{t('maintenance.workdayEnd.probeActive')}</p>
          ) : null}
          </div>
        </div>
      ) : null}

      {showReport && status.last ? (
        <MorningReport run={status.last} now={now} onDismiss={() => { void dismiss(status.last!); }} />
      ) : null}
    </div>
  );
}

/** "End of day today at 17:21": two runs on one day tell themselves apart by their time. */
function reportTitle(run: WorkdayRun, now: number): string {
  const time = formatTime(run.startedAt);
  const day = reportDay(run, now);
  if (day === 'today') return t('maintenance.workdayEnd.reportToday', { time });
  if (day === 'yesterday') return t('maintenance.workdayEnd.reportYesterday', { time });
  return t('maintenance.workdayEnd.reportOn', { date: formatDate(run.startedAt), time });
}

function MorningReport({ run, now, onDismiss }: { run: WorkdayRun; now: number; onDismiss: () => void }): ReactElement {
  const steps = orderReportSteps(run.steps);
  const duration = runDurationMs(run);
  const formatted = duration != null ? formatDuration(duration) : null;
  return (
    <div
      className={`${BOX_CLASS} z-30`}
      data-testid="workday-end-report"
      role="status"
    >
      <div className={HEAD_CLASS}>
        <h2 className="text-base font-medium">{reportTitle(run, now)}</h2>
        <Button type="button" variant="ghost" size="sm" onClick={onDismiss} data-testid="workday-end-dismiss">
          {t('maintenance.workdayEnd.dismiss')}
        </Button>
      </div>
      <div className={LIST_CLASS} data-testid="workday-end-scroll">
      {formatted ? (
        <p className="mb-2 text-sm text-muted-foreground">
          {t('maintenance.workdayEnd.duration', { minutes: formatted.minutes, seconds: formatted.seconds })}
        </p>
      ) : null}
      <div>
        {steps.map((step) => (
          <StepRow key={step.id} step={step} />
        ))}
      </div>
      {run.probe ? (
        <p className="mt-2 text-xs text-muted-foreground">{t('maintenance.workdayEnd.reportTrial')}</p>
      ) : null}
      </div>
    </div>
  );
}
