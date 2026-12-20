'use client';

/**
 * The state of Timon itself in the cockpit's head: one dot in the worst colour
 * of the daemon's checks. A click opens the list: what was checked, what it
 * found, and what to do. It only shows; nothing is started from here. An
 * account that may not read the install's state sees nothing.
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';
import {
  HEALTH_STATE_LABEL, healthCheckLabel, healthReportOf, healthText, sortedChecks, type HealthReport, type HealthStatus,
} from '@/lib/health';
import { formatTime } from '@/lib/intl';
import { t } from '@/lib/i18n';
import { sseOn } from '@/lib/sse-stream';

const REFRESH_MS = 60_000;

const DOT: Record<HealthStatus, string> = {
  green: 'bg-emerald-500',
  yellow: 'bg-amber-500',
  red: 'bg-destructive',
  unknown: 'bg-muted-foreground/40',
  off: 'bg-muted-foreground/20',
};

function useHealth(): HealthReport | null {
  const [report, setReport] = useState<HealthReport | null>(null);
  useEffect(() => {
    let alive = true;
    async function refresh() {
      if (document.visibilityState === 'hidden') return;
      try {
        const res = await fetch('/api/ui/health', { cache: 'no-store' });
        if (!alive) return;
        // Refused, or a daemon without this: no stale colour stays behind.
        if (res.status >= 400 && res.status < 500) setReport(null);
        else if (res.ok) setReport(healthReportOf(await res.json()));
      } catch { /* keep the last state */ }
    }
    const look = () => { void refresh(); };
    look();
    const poll = setInterval(look, REFRESH_MS);
    document.addEventListener('visibilitychange', look);
    const stop = sseOn('notifications_changed', look);
    return () => { alive = false; clearInterval(poll); document.removeEventListener('visibilitychange', look); stop(); };
  }, []);
  return report;
}

/** The list behind the dot. */
export function HealthList({ report }: { report: HealthReport }): ReactElement {
  return (
    <>
      <p className="pb-1 text-xs text-muted-foreground">{t('cockpit.board.health.checkedAt', { time: formatTime(report.at) })}</p>
      <ul className="space-y-2" data-board-health-list="">
        {sortedChecks(report.checks).map((check) => (
          <li key={check.id} className="flex min-w-0 items-start gap-2" data-board-health-check={check.id} data-status={check.status}>
            <span role="img" aria-label={t(HEALTH_STATE_LABEL[check.status])} title={t(HEALTH_STATE_LABEL[check.status])} className={`mt-1.5 size-2 shrink-0 rounded-full ${DOT[check.status]}`} />
            <span className={`min-w-0 flex-1 ${check.status === 'off' ? 'text-muted-foreground' : ''}`}>
              <span className="font-medium">{healthCheckLabel(check.id)}</span>
              <span className="block text-muted-foreground">{healthText(check)}</span>
              {check.action ? <span className="block">{healthText(check.action)}</span> : null}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

export function BoardHealth(): ReactElement | null {
  const report = useHealth();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (ev: PointerEvent) => { if (!box.current?.contains(ev.target as Node)) setOpen(false); };
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  if (!report) return null;
  const state = t(HEALTH_STATE_LABEL[report.worst]);
  return (
    <div ref={box} className="shrink-0 px-2 pt-2 text-sm md:px-3 md:pt-3" data-board-health={report.worst}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={t('cockpit.board.health.show', { state })}
        title={state}
        className="flex items-center gap-2 rounded-md text-muted-foreground transition-colors hover:text-foreground"
        data-board-health-toggle=""
      >
        <span aria-hidden className={`size-2 shrink-0 rounded-full ${DOT[report.worst]}`} />
        <span className="whitespace-nowrap">{t('cockpit.board.health.title')}</span>
      </button>
      {/* Placed against the head's whole row: from this button it would leave a phone's screen. */}
      {open ? (
        <div className="absolute left-2 right-2 top-full z-30 mt-1 max-h-96 overflow-y-auto rounded-md bg-popover p-3 text-popover-foreground shadow-lg ring-1 ring-foreground/10 md:left-auto md:right-3 md:w-96">
          <HealthList report={report} />
        </div>
      ) : null}
    </div>
  );
}
