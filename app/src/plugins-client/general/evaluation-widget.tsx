'use client';

/**
 * "Evaluation": what the evaluator measured on the last jobs (daemon
 * `GET /api/evaluations/summary`). The person places the card. A row opens in
 * place to show each dimension with its points, weight and figures (daemon
 * `GET /api/evaluations/chain/:id`). Every figure comes from the daemon; when
 * it cannot answer, the card says so in one sentence and never fills in an
 * example. In an open row the person says whether the score is right (daemon
 * `POST /api/evaluations/chain/:id/feedback`) and may keep their words as a rule.
 * The General's work plans have their own list (`GET /api/evaluations/plan/:id`).
 */

import { Tile } from '@/components/tile';
import type { WidgetProps } from '@/components/widget-host/widget-props';
import { apiErrorMessage } from '@/lib/api-error';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  agreementPercent,
  deductionSentence,
  dimensionLabel,
  dimensionLines,
  dimensionScoreText,
  disagreeBody,
  FEEDBACK_NOTE_MAX,
  FEEDBACK_REASONS,
  feedbackSentence,
  parseEvaluationDetail,
  parseEvaluationSummary,
  RECENT_SHOWN,
  scoreWordText,
  type EvaluationDetail,
  type EvaluationFeedback,
  type EvaluationListItem,
  type EvaluationSummary,
  type FeedbackReason,
  type VoteBody,
} from './evaluation-view';

const POLL_MS = 60_000;
const K = 'cockpit.evaluation';

/** The open row's detail: loading, read, or unreadable. */
export type EvaluationDetailState =
  | { status: 'loading' }
  | { status: 'ready'; detail: EvaluationDetail }
  | { status: 'failed' };

/**
 * What the model's judgement is doing, in one line. An older daemon sends neither `running` nor
 * `open`: then there is nothing to say while it is allowed, and "off" still says so when it is not.
 */
export function judgeProgress(judgements: NonNullable<EvaluationSummary['judgements']>): string | null {
  if (!judgements.allowed) return t(`${K}.judgeProgress.off`);
  const open = judgements.open ?? 0;
  const model = judgements.model || t(`${K}.judgeProgress.modelFallback`);
  if (judgements.running) {
    return open > 0 ? t(`${K}.judgeProgress.running`, { model, open }) : t(`${K}.judgeProgress.runningLast`, { model });
  }
  return open > 0 ? t(`${K}.judgeProgress.waiting`, { open }) : null;
}

/** Nothing evaluated: a zero table would look like made-up content. */
export function evaluationIsEmpty(summary: EvaluationSummary): boolean {
  return summary.evaluated === 0
    && summary.recent.length === 0
    && (summary.plans?.evaluated ?? 0) === 0
    && (summary.runs?.evaluated ?? 0) === 0;
}

const BUTTON = 'rounded-lg bg-primary/10 px-2 py-1 text-[11px] font-medium hover:bg-primary/20 disabled:opacity-50';

/** Sends a vote; the sentence of the refusal, or null once it is stored. */
export type VoteHandler = (id: string, body: VoteBody) => Promise<string | null>;

/** "Right" in one click, "Not right" with a reason and, if the person wants, their words as a rule. */
export function FeedbackSection({ feedback, onVote, defaultOpen = false }: {
  feedback: EvaluationFeedback | null;
  onVote: (body: VoteBody) => Promise<string | null>;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [reason, setReason] = useState<FeedbackReason | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (body: VoteBody) => {
    setBusy(true);
    const refusal = await onVote(body);
    setBusy(false);
    setError(refusal);
    if (refusal === null) { setOpen(false); setReason(null); setNote(''); }
  };
  return (
    <div className="flex flex-col gap-1.5 rounded-lg bg-background/70 px-2 py-1.5">
      <span className="text-[11px] text-muted-foreground">
        {feedback ? feedbackSentence(feedback) : t(`${K}.feedback.question`)}
      </span>
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className={BUTTON} disabled={busy} onClick={() => { void send({ vote: 'agree' }); }}>
          {t(`${K}.feedback.agree`)}
        </button>
        <button type="button" className={BUTTON} disabled={busy} aria-expanded={open} onClick={() => { setOpen(!open); }}>
          {t(`${K}.feedback.disagree`)}
        </button>
      </div>
      {open ? (
        <>
          <div className="flex flex-wrap gap-1" role="group" aria-label={t(`${K}.feedback.reasonLabel`)}>
            {FEEDBACK_REASONS.map((code) => (
              <button
                key={code}
                type="button"
                aria-pressed={reason === code}
                className={cn('rounded-md px-1.5 py-0.5 text-[11px]', reason === code ? 'bg-primary/25 font-medium' : 'bg-muted hover:bg-muted/80')}
                onClick={() => { setReason(code); }}
              >
                {t(`${K}.feedback.reason.${code}`)}
              </button>
            ))}
          </div>
          <textarea
            value={note}
            rows={2}
            maxLength={FEEDBACK_NOTE_MAX}
            placeholder={t(`${K}.feedback.notePlaceholder`)}
            aria-label={t(`${K}.feedback.notePlaceholder`)}
            onChange={(event) => { setNote(event.target.value); }}
            className="w-full resize-y rounded-lg bg-background/80 px-2 py-1.5 text-[12px] leading-snug outline-none focus:ring-1 focus:ring-primary/40"
          />
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              className={BUTTON}
              disabled={busy || reason === null}
              onClick={() => { if (reason) void send(disagreeBody(reason, note, false)); }}
            >
              {t(`${K}.feedback.send`)}
            </button>
            <button
              type="button"
              className={BUTTON}
              disabled={busy || reason === null || note.trim() === ''}
              title={t(`${K}.feedback.rememberHint`)}
              onClick={() => { if (reason) void send(disagreeBody(reason, note, true)); }}
            >
              {t(`${K}.feedback.remember`)}
            </button>
          </div>
        </>
      ) : null}
      {error ? <span className="text-[11px] text-destructive" role="alert">{error}</span> : null}
    </div>
  );
}

function DetailPanel({ state, onVote }: { state: EvaluationDetailState; onVote?: VoteHandler }) {
  if (state.status === 'loading') {
    return <p className="px-1 text-[11px] text-muted-foreground" role="status">{t(`${K}.detailLoading`)}</p>;
  }
  if (state.status === 'failed') {
    return <p className="px-1 text-[11px] text-destructive">{t(`${K}.detailUnreadable`)}</p>;
  }
  const { detail } = state;
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-[11px] text-muted-foreground">{t(detail.judged ? `${K}.judged` : `${K}.measuredOnly`)}</p>
      {detail.judgeReason ? <p className="text-[11px]">{t(`${K}.judgeReason`, { reason: detail.judgeReason })}</p> : null}
      <ul className="flex flex-col gap-1.5">
        {detail.dimensions.map((dimension) => (
          <li key={dimension.key} className="flex flex-col gap-0.5 rounded-lg bg-background/70 px-2 py-1.5">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">{dimensionLabel(dimension.key)}</span>
              <span className="text-[11px] tabular-nums text-muted-foreground">{dimensionScoreText(dimension)}</span>
            </div>
            {dimensionLines(dimension, detail.facts).map((line) => (
              <span key={line} className="text-[11px] tabular-nums text-muted-foreground">{line}</span>
            ))}
          </li>
        ))}
      </ul>
      {onVote && detail.feedback !== undefined ? (
        <FeedbackSection feedback={detail.feedback} onVote={(body) => onVote(detail.item.subjectId, body)} />
      ) : null}
    </div>
  );
}

function EvaluationRow({ item, open, detail, onToggle, onVote }: {
  item: EvaluationListItem;
  open: boolean;
  detail: EvaluationDetailState | null;
  onToggle?: (item: EvaluationListItem) => void;
  onVote?: VoteHandler;
}) {
  const word = scoreWordText(item.word, item.score);
  const deduction = deductionSentence(item.biggestDeduction, item.deductionDetail);
  const head = (
    <>
      <span className="flex flex-wrap items-baseline gap-x-2">
        <span className="min-w-0 truncate font-medium">{item.title ?? t(`${K}.untitled`)}</span>
        {item.role === 'reviewer' ? (
          <span className="text-[11px] text-muted-foreground">{t(`${K}.reviewerRole`)}</span>
        ) : null}
      </span>
      <span className="text-[11px] tabular-nums text-muted-foreground">
        {item.score === null ? t(`${K}.noScore`) : t(`${K}.points`, { score: Math.round(item.score) })}
        {word ? ` · ${word}` : ''}
      </span>
      {deduction ? <span className="text-[11px] text-muted-foreground">{deduction}</span> : null}
    </>
  );
  return (
    <li className="flex flex-col gap-1.5 rounded-xl bg-card/70 px-3 py-2 text-[12px]">
      {onToggle ? (
        <button
          type="button"
          className="flex flex-col gap-0.5 text-left"
          aria-expanded={open}
          onClick={() => { onToggle(item); }}
        >
          {head}
        </button>
      ) : (
        <div className="flex flex-col gap-0.5">{head}</div>
      )}
      {open && detail ? <DetailPanel state={detail} onVote={onVote} /> : null}
    </li>
  );
}

export function EvaluationPanel({ summary, failed, openId = null, detail = null, onToggle, onVote }: {
  summary: EvaluationSummary | null;
  /** The daemon did not answer with a summary (no route yet, an error, another shape). */
  failed: boolean;
  openId?: string | null;
  detail?: EvaluationDetailState | null;
  /** Opens or closes a row. Without it the rows do not open. */
  onToggle?: (item: EvaluationListItem) => void;
  /** Sends the person's vote. Without it an open row has no buttons. */
  onVote?: VoteHandler;
}) {
  if (failed && !summary) {
    return <p className="px-1 py-3 text-center text-[11px] text-muted-foreground">{t(`${K}.unavailable`)}</p>;
  }
  if (!summary) return null;
  if (!summary.enabled) {
    return <p className="px-1 py-3 text-center text-[11px] text-muted-foreground">{t(`${K}.off`)}</p>;
  }
  if (evaluationIsEmpty(summary)) {
    return <p className="px-1 py-3 text-center text-[11px] text-muted-foreground">{t(`${K}.empty`)}</p>;
  }
  const row = (item: EvaluationListItem) => (
    <EvaluationRow
      // Without the revision: a late CI result must not wipe a note being typed.
      key={`${item.subjectId}-${item.role}`}
      item={item}
      open={openId === item.subjectId}
      detail={openId === item.subjectId ? detail : null}
      onToggle={onToggle}
      onVote={onVote}
    />
  );
  const judgeLine = summary.judgements ? judgeProgress(summary.judgements) : null;
  const agreement = summary.agreementRate === null
    ? t(`${K}.agreementNone`)
    : t(`${K}.agreement`, { percent: agreementPercent(summary.agreementRate) });
  return (
    <div className="pointer-events-auto flex flex-1 flex-col gap-2 overflow-y-auto pr-1 scrollbar-none">
      <div className="flex flex-col gap-0.5 rounded-xl bg-card/70 px-3 py-2 text-[12px]">
        <div className="flex flex-wrap items-baseline gap-x-2">
          {summary.averageScore !== null ? (
            <span className="font-medium tabular-nums">
              {t(`${K}.average`, { score: Math.round(summary.averageScore), days: summary.windowDays })}
            </span>
          ) : null}
          {summary.trial ? (
            <span className="rounded-md bg-amber-500/15 px-1.5 text-[10.5px] font-medium" title={t(`${K}.trialHint`)}>
              {t(`${K}.trial`)}
            </span>
          ) : null}
        </div>
        <span className="text-[11px] tabular-nums text-muted-foreground">{t(`${K}.evaluated`, { count: summary.evaluated })}</span>
      </div>
      <ul className="flex flex-col gap-0.5 rounded-xl bg-card/70 px-3 py-2 text-[12px] tabular-nums">
        <li>{t(`${K}.withoutRework`, { count: summary.withoutRework.count, of: summary.withoutRework.of })}</li>
        <li>{t(`${K}.ciFirstGreen`, { count: summary.ciFirstGreen.count, of: summary.ciFirstGreen.of })}</li>
        <li>{t(`${K}.corrections`, { n: summary.personCorrections })}</li>
        <li>{agreement}</li>
        {judgeLine ? <li>{judgeLine}</li> : null}
        {summary.judgements?.allowed ? (
          <li>{t(`${K}.judgementsToday`, { today: summary.judgements.today, cap: summary.judgements.cap })}</li>
        ) : null}
      </ul>
      <ul className="flex flex-col gap-2">
        {summary.recent.slice(0, RECENT_SHOWN).map(row)}
      </ul>
      {summary.plans && summary.plans.evaluated > 0 ? (
        <section className="flex flex-col gap-2">
          <div className="flex flex-col gap-0.5 px-1">
            <h3 className="text-[12px] font-medium">{t(`${K}.plans.title`)}</h3>
            <span className="text-[11px] tabular-nums text-muted-foreground">
              {t(`${K}.plans.evaluated`, { count: summary.plans.evaluated })}
              {summary.plans.averageScore !== null
                ? ` · ${t(`${K}.average`, { score: Math.round(summary.plans.averageScore), days: summary.windowDays })}`
                : ''}
            </span>
          </div>
          <ul className="flex flex-col gap-2">{summary.plans.recent.slice(0, RECENT_SHOWN).map(row)}</ul>
        </section>
      ) : null}
      {summary.runs && summary.runs.evaluated > 0 ? (
        <section className="flex flex-col gap-2">
          <div className="flex flex-col gap-0.5 px-1">
            <h3 className="text-[12px] font-medium">{t(`${K}.runs.title`)}</h3>
            <span className="text-[11px] tabular-nums text-muted-foreground">
              {t(`${K}.runs.evaluated`, { count: summary.runs.evaluated })}
              {summary.runs.averageScore !== null
                ? ` · ${t(`${K}.average`, { score: Math.round(summary.runs.averageScore), days: summary.windowDays })}`
                : ''}
            </span>
          </div>
          <ul className="flex flex-col gap-2">{summary.runs.recent.slice(0, RECENT_SHOWN).map(row)}</ul>
        </section>
      ) : null}
      <p className={cn('px-1 text-[11px]', summary.chainIntact ? 'text-muted-foreground' : 'text-destructive')}>
        {t(summary.chainIntact ? `${K}.chainIntact` : `${K}.chainBroken`)}
      </p>
    </div>
  );
}

export function EvaluationWidget({ handle, className }: WidgetProps) {
  const [summary, setSummary] = useState<EvaluationSummary | null>(null);
  const [failed, setFailed] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<EvaluationDetailState | null>(null);
  // The row asked last: a slower answer for a row closed since is dropped.
  const asked = useRef<string | null>(null);

  const read = useCallback(async () => {
    try {
      const res = await fetch('/api/ui/evaluations/summary', { cache: 'no-store' });
      const body: unknown = await res.json().catch(() => null);
      const parsed = res.ok ? parseEvaluationSummary(body) : null;
      if (!parsed) { setFailed(true); return; }
      setSummary(parsed);
      setFailed(false);
    } catch { setFailed(true); }
  }, []);

  useEffect(() => {
    void read();
    const timer = setInterval(() => { void read(); }, POLL_MS);
    return () => { clearInterval(timer); };
  }, [read]);

  const toggle = useCallback(async ({ subjectId: id, subjectKind }: EvaluationListItem) => {
    if (asked.current === id) {
      asked.current = null;
      setOpenId(null);
      setDetail(null);
      return;
    }
    asked.current = id;
    setOpenId(id);
    setDetail({ status: 'loading' });
    let next: EvaluationDetailState = { status: 'failed' };
    try {
      const res = await fetch(`/api/ui/evaluations/${subjectKind}/${encodeURIComponent(id)}`, { cache: 'no-store' });
      const body: unknown = await res.json().catch(() => null);
      const parsed = res.ok ? parseEvaluationDetail(body) : null;
      if (parsed) next = { status: 'ready', detail: parsed };
    } catch { /* stays failed */ }
    if (asked.current === id) setDetail(next);
  }, []);

  const vote = useCallback<VoteHandler>(async (id, body) => {
    try {
      const res = await fetch(`/api/ui/evaluations/chain/${encodeURIComponent(id)}/feedback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const answer: unknown = await res.json().catch(() => null);
      if (!res.ok) return apiErrorMessage(answer, { status: res.status });
      const parsed = parseEvaluationDetail(answer);
      if (parsed && asked.current === id) setDetail({ status: 'ready', detail: parsed });
    } catch { return t(`${K}.feedback.failed`); }
    void read();
    return null;
  }, [read]);

  return (
    <Tile
      title={t(`${K}.title`)}
      actions={handle}
      className={className}
      bodyClassName="p-3"
    >
      <EvaluationPanel
        summary={summary}
        failed={failed}
        openId={openId}
        detail={detail}
        onToggle={(item) => { void toggle(item); }}
        onVote={vote}
      />
    </Tile>
  );
}
