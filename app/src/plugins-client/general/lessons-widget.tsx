'use client';

/**
 * "Learning": the counts the daemon reads from its own tables
 * (`lesson-summary.ts`). The person places the card. It shows those counts,
 * or one sentence when learning is off or nothing has been stored. It never
 * fills in an example.
 */

import { Tile } from '@/components/tile';
import type { WidgetProps } from '@/components/widget-host/widget-props';
import { t } from '@/lib/i18n';
import { useCallback, useEffect, useState } from 'react';

export type LessonRuleLine = { advice: string; count: number; lastSeen: number };

/** A model's wording that no task is shown until the person takes it over. */
export type LessonWordingLine = { id: string; current: string; proposed: string; count: number; rule: boolean };

export type LessonSummary = {
  enabled: boolean;
  lessons: number;
  observed: number;
  verified: number;
  rules: number;
  modelCallsToday: number;
  modelCallCap: number;
  failed: number;
  queued: number;
  recentRules: LessonRuleLine[];
  /** Absent from a daemon older than the confirmation step: read as none. */
  awaitingWording?: LessonWordingLine[];
};

const POLL_MS = 60_000;

function isWording(value: unknown): value is LessonWordingLine {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'string' && typeof row.current === 'string' && typeof row.proposed === 'string'
    && typeof row.count === 'number' && typeof row.rule === 'boolean';
}

function isRule(value: unknown): value is LessonRuleLine {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.advice === 'string' && typeof row.count === 'number' && typeof row.lastSeen === 'number';
}

function isSummary(value: unknown): value is LessonSummary {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  const numbers = ['lessons', 'observed', 'verified', 'rules', 'modelCallsToday', 'modelCallCap', 'failed', 'queued'] as const;
  return typeof row.enabled === 'boolean'
    && numbers.every((key) => typeof row[key] === 'number')
    && Array.isArray(row.recentRules)
    && row.recentRules.every(isRule)
    && (row.awaitingWording === undefined || (Array.isArray(row.awaitingWording) && row.awaitingWording.every(isWording)));
}

/** Nothing stored yet: a zero table would look like made-up content. */
export function lessonsAreEmpty(summary: LessonSummary): boolean {
  return summary.lessons === 0
    && summary.rules === 0
    && summary.failed === 0
    && summary.queued === 0
    && summary.modelCallsToday === 0
    && summary.recentRules.length === 0
    && (summary.awaitingWording ?? []).length === 0;
}

function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function LessonsPanel({ summary, failed, onTakeOver, takeOverFailed = false }: {
  summary: LessonSummary | null;
  failed: boolean;
  /** Takes a waiting wording over. Without it the wording is shown, with no button. */
  onTakeOver?: (id: string) => void;
  takeOverFailed?: boolean;
}) {
  if (failed && !summary) {
    return <p className="px-1 py-3 text-center text-[11px] text-destructive">{t('cockpit.lessons.unreadable')}</p>;
  }
  if (!summary) return null;
  if (!summary.enabled) {
    return <p className="px-1 py-3 text-center text-[11px] text-muted-foreground">{t('cockpit.lessons.off')}</p>;
  }
  if (lessonsAreEmpty(summary)) {
    return <p className="px-1 py-3 text-center text-[11px] text-muted-foreground">{t('cockpit.lessons.empty')}</p>;
  }
  return (
    <ul className="pointer-events-auto flex flex-1 flex-col gap-2 overflow-y-auto pr-1 scrollbar-none">
      <li className="rounded-xl bg-card/70 px-3 py-2 text-[12px]">
        {t('cockpit.lessons.counts', { count: summary.lessons, observed: summary.observed, verified: summary.verified })}
      </li>
      <li className="rounded-xl bg-card/70 px-3 py-2 text-[12px]">
        {t('cockpit.lessons.rules', { count: summary.rules })}
      </li>
      <li className="rounded-xl bg-card/70 px-3 py-2 text-[12px] tabular-nums">
        {t('cockpit.lessons.modelCalls', { used: summary.modelCallsToday, cap: summary.modelCallCap })}
      </li>
      <li className="rounded-xl bg-card/70 px-3 py-2 text-[12px] tabular-nums">
        {t('cockpit.lessons.queue', { failed: summary.failed, queued: summary.queued })}
      </li>
      {summary.recentRules.map((rule, index) => (
        <li key={`${rule.lastSeen}-${index}`} className="rounded-xl bg-card/70 px-3 py-2 text-[12px]">
          {t('cockpit.lessons.ruleLine', { advice: rule.advice, count: rule.count, when: day(rule.lastSeen) })}
        </li>
      ))}
      {(summary.awaitingWording ?? []).map((wording) => (
        <li key={wording.id} className="flex flex-col gap-1 rounded-xl bg-amber-500/10 px-3 py-2 text-[12px]">
          <span>{t('cockpit.lessons.wordingProposed', { proposed: wording.proposed })}</span>
          <span className="text-muted-foreground">{t('cockpit.lessons.wordingCurrent', { current: wording.current })}</span>
          {onTakeOver ? (
            <button
              type="button"
              className="self-start rounded-lg bg-primary/10 px-2 py-1 text-[11px] font-medium hover:bg-primary/20"
              onClick={() => { onTakeOver(wording.id); }}
            >
              {t('cockpit.lessons.takeOver')}
            </button>
          ) : null}
        </li>
      ))}
      {takeOverFailed ? (
        <li className="px-1 text-[11px] text-destructive">{t('cockpit.lessons.takeOverFailed')}</li>
      ) : null}
    </ul>
  );
}

export function LessonsWidget({ handle, className }: WidgetProps) {
  const [summary, setSummary] = useState<LessonSummary | null>(null);
  const [failed, setFailed] = useState(false);

  const read = useCallback(async () => {
    try {
      const res = await fetch('/api/ui/lessons/summary', { cache: 'no-store' });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok || !isSummary(body)) { setFailed(true); return; }
      setSummary(body);
      setFailed(false);
    } catch { setFailed(true); }
  }, []);

  useEffect(() => {
    void read();
    const timer = setInterval(() => { void read(); }, POLL_MS);
    return () => { clearInterval(timer); };
  }, [read]);

  const [takeOverFailed, setTakeOverFailed] = useState(false);
  const takeOver = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/ui/lessons/patterns/${encodeURIComponent(id)}/confirm-wording`, { method: 'POST' });
      setTakeOverFailed(!res.ok);
    } catch { setTakeOverFailed(true); }
    await read();
  }, [read]);

  return (
    <Tile
      title={t('cockpit.lessons.title')}
      actions={handle}
      className={className}
      bodyClassName="p-3"
    >
      <LessonsPanel
        summary={summary}
        failed={failed}
        onTakeOver={(id) => { void takeOver(id); }}
        takeOverFailed={takeOverFailed}
      />
    </Tile>
  );
}
