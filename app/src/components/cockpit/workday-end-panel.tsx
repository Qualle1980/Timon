'use client';

/**
 * End-of-workday (Feierabend) surface: header button, confirm dialog with
 * probe checkbox, calm progress panel and countdown. The morning report card
 * is replaced by the morning briefing overlay (`morning-briefing-card.tsx`).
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
import { useMe } from '@/hooks/use-me';
import {
  adviserBinTrouble,
  adviserEntries,
  adviserSummaryParts,
  countdownSeconds,
  panelRun,
  STATE_LABEL,
  STEP_LABEL,
  stepCountLabel,
  stepReasons,
  unsavedSummary,
  type WorkdayEndStatus,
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
 * Trouble with the Recycle Bin is never folded: a leftover that vanished without a record there
 * is shown at once, with its path.
 */
function AdviserDetails({ step }: { step: WorkdayStep }): ReactElement | null {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const parts = adviserSummaryParts(step);
  const entries = adviserEntries(step);
  const trouble = adviserBinTrouble(step);
  const waiting = step.result?.adviser?.waitingRules ?? 0;
  if (!step.result?.adviser) return null;
  return (
    <div>
      {trouble && trouble.lost > 0 ? (
        <div className="my-1 rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive" role="alert" data-testid="workday-adviser-lost">
          <div className="font-semibold">{t('maintenance.workdayEnd.adviser.lost', { count: trouble.lost })}</div>
          {trouble.lostPaths.map((path) => (
            <div key={path} className="break-all" data-testid="workday-adviser-lost-path">{path}</div>
          ))}
          <div>{t('maintenance.workdayEnd.adviser.lostStop')}</div>
        </div>
      ) : null}
      {trouble && trouble.noBin > 0 ? (
        <div className="text-xs font-semibold text-foreground" data-testid="workday-adviser-no-bin">
          {t('maintenance.workdayEnd.adviser.noBin', { drives: trouble.drives || t('maintenance.workdayEnd.adviser.someDrive'), count: trouble.noBin })}
        </div>
      ) : null}
      {parts.length > 0 || !trouble ? (
        <div className="text-xs text-foreground/90" data-testid="workday-adviser-summary">
          {parts.length === 0
            ? t('maintenance.workdayEnd.adviser.summary.nothing')
            : parts.map((p) => t(`maintenance.workdayEnd.adviser.summary.${p.key}`, { count: p.count })).join(', ')}
        </div>
      ) : null}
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

/**
 * `phone`: a run is one small button with its progress, so the chat stays free; it opens the box and
 * the box folds back. The countdown before the PC switches off is always shown in full.
 */
export function WorkdayEndControls({ phone = false }: { phone?: boolean } = {}): ReactElement | null {
  const me = useMe();
  const [status, setStatus] = useState<WorkdayEndStatus | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [probe, setProbe] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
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
    if (!active) return;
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

  const folded = phone && !unfolded && !inCountdown;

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

      {active && current && folded ? (
        <Button type="button" variant="secondary" size="sm" onClick={() => setUnfolded(true)} data-testid="workday-end-folded">
          {t('maintenance.workdayEnd.runningShort', {
            done: current.steps.filter((s) => s.state !== 'waiting' && s.state !== 'running').length,
            total: current.steps.length,
          })}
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

      {active && current && !folded ? (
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
            <div className="flex shrink-0 items-center gap-1">
              {phone && !inCountdown ? (
                <Button type="button" variant="secondary" size="sm" onClick={() => setUnfolded(false)} data-testid="workday-end-fold">
                  {t('maintenance.workdayEnd.fold')}
                </Button>
              ) : null}
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => { void cancel(); }} data-testid="workday-end-cancel">
                {t('maintenance.workdayEnd.cancel')}
              </Button>
            </div>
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
    </div>
  );
}
