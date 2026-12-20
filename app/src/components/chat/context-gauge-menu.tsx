'use client';

import { useState, type ReactNode } from 'react';
import { Loader2, Minimize2 } from 'lucide-react';
import { formatContextWindow } from '@/lib/context-window';
import {
  GENERAL_CONTEXT_WINDOW_MAX, GENERAL_CONTEXT_WINDOW_MIN, parseGeneralContextWindow, type GeneralHandoffStatus,
} from '@/lib/general-context-window';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { t } from '@/lib/i18n';
import {
  compactPhaseLabel,
  compactProgress,
  isRunning,
  type CompactSnapshot,
} from '@/lib/mission-compact';
import { contextRingTone } from './context-ring';

/** Past this share of the window, the panel advises compacting — the same
 *  threshold as the chat's one-shot nudge. */
export const COMPACT_ADVISED_PCT = 80;

/** `950`, `9.5k`, `132k`, `1.2M`: tokens at a glance. */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1_000) return (n / 1_000).toFixed(n >= 10_000 ? 0 : 1) + 'k';
  return String(n);
}

export type GaugeInfo = {
  /** Tokens the last turn filled. */
  used: number;
  /** The model's window, null when unknown. */
  limit: number | null;
  model: string;
  /** Backend, with its account when it is one. */
  backend: string;
  totalIn: number;
  totalOut: number;
  /** Only in the General's chat: its handoff threshold and where its handoff stands. */
  handoff?: { thresholdPct: number; status: GeneralHandoffStatus } | null;
};

/** The General's own limit, set from its ring (`lib/general-context-window.ts`). */
export type LimitControl = {
  /** The configured limit; null when there is none, undefined while it loads. */
  tokens: number | null | undefined;
  saving: boolean;
  /** Saves a parsed value; false = the daemon refused it. */
  save: (tokens: number) => Promise<boolean>;
};

type Actions = {
  compaction: CompactSnapshot;
  /** Only in the General's chat. */
  limitControl?: LimitControl | null;
  /** The backend compacts its own session: same conversation, shorter context. */
  nativeCompact: boolean;
  /** A turn is running: a native compaction would be refused. */
  thinking: boolean;
  /** Compacts on the same LLM, in one click. Null = read-only agent. */
  onCompact: (() => void) | null;
  /** Opens the LLM dialog to compact onto another model. */
  onCompactElsewhere: (() => void) | null;
  /** Opens the conversation a finished fork continues in. */
  onOpenTarget: ((missionId: string) => void) | null;
};

/** The line under the General's gauge: what its handoff is doing, null while there is nothing to say. */
function handoffLine(status: GeneralHandoffStatus): { text: string; danger: boolean } | null {
  if (status === 'coming') return { text: t('compact.handoffComing'), danger: false };
  if (status === 'running') return { text: t('compact.handoffRunning'), danger: false };
  if (status === 'failed') return { text: t('compact.handoffFailed'), danger: true };
  return null;
}

function GaugeDetails({ info }: { info: GaugeInfo }) {
  const handoff = info.handoff ?? null;
  const share = info.limit && info.limit > 0 ? Math.round((info.used / info.limit) * 100) : null;
  // The General's gauge keeps its limit past 100 %: the percentage says how far over it is.
  const pct = share === null ? null : handoff ? share : Math.min(100, share);
  const tone = contextRingTone(info.used, info.limit, handoff?.thresholdPct);
  const danger = tone === 'danger';
  const warning = tone === 'warning';
  const advised = !handoff && pct !== null && pct >= COMPACT_ADVISED_PCT;
  const line = handoff ? handoffLine(handoff.status) : null;
  return (
    <div className="space-y-2 px-2 pb-1 pt-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-xs font-medium text-foreground">{t('compact.contextWindow')}</span>
        {pct !== null && (
          <span className={cn('text-xs tabular-nums', danger ? 'text-destructive' : warning ? 'text-amber-700 dark:text-amber-300' : 'text-muted-foreground')}>
            {t('compact.pct', { pct })}
          </span>
        )}
      </div>
      <div
        role="meter"
        aria-label={t('compact.contextWindow')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct === null ? undefined : Math.min(100, pct)}
        className="h-1 overflow-hidden rounded-full bg-muted"
      >
        {pct !== null && (
          <div
            className={cn('h-full rounded-full transition-[width]', danger ? 'bg-destructive' : warning ? 'bg-amber-500' : 'bg-foreground/50')}
            style={{ width: `${Math.min(100, Math.max(pct, 2))}%` }}
          />
        )}
      </div>
      <div className="flex items-baseline justify-between gap-3 text-[11px] text-muted-foreground">
        <span className="tabular-nums" data-gauge-usage="">
          {pct !== null && info.limit
            ? t('compact.usage', { used: fmtTokens(info.used), limit: fmtTokens(info.limit) })
            : t('compact.usageUnknown', { used: fmtTokens(info.used) })}
        </span>
        {info.totalOut > 0 && (
          <span className="tabular-nums">{t('compact.generated', { out: fmtTokens(info.totalOut) })}</span>
        )}
      </div>
      <p className="truncate text-[11px] text-muted-foreground" title={`${info.model} · ${info.backend}`}>
        <span className="text-foreground">{info.model}</span> · {info.backend}
      </p>
      {advised && <p className="text-[11px] text-destructive">{t('compact.advised')}</p>}
      {line && (
        <p
          data-general-handoff={handoff?.status ?? undefined}
          className={cn('text-[11px]', line.danger ? 'text-destructive' : 'text-amber-700 dark:text-amber-300')}
        >
          {line.text}
        </p>
      )}
    </div>
  );
}

/**
 * The General's limit, typed as in the provider settings (`400k`, `1M`). From its handoff threshold
 * the General writes its handoff and goes on on a fresh session; the CLI only compacts above the
 * limit. The hint says so in one line.
 */
export function GeneralLimitField({ control, thresholdPct = 80 }: { control: LimitControl; thresholdPct?: number }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shown = draft ?? (control.tokens != null ? formatContextWindow(control.tokens) : '');
  const submit = async () => {
    if (draft === null) return;
    const tokens = parseGeneralContextWindow(draft);
    if (tokens === undefined) {
      setError(t('compact.generalLimitInvalid', { min: fmtTokens(GENERAL_CONTEXT_WINDOW_MIN), max: fmtTokens(GENERAL_CONTEXT_WINDOW_MAX) }));
      return;
    }
    const ok = await control.save(tokens);
    if (ok) { setDraft(null); setError(null); } else setError(t('compact.generalLimitFailed'));
  };
  return (
    <div className="space-y-1 px-2 pb-1 pt-1" data-general-limit="" onKeyDown={(e) => e.stopPropagation()}>
      <div className="flex items-center justify-between gap-2">
        <label htmlFor="general-context-limit" className="text-xs font-medium text-foreground">{t('compact.generalLimit')}</label>
        <div className="flex items-center gap-1">
          <input
            id="general-context-limit"
            value={shown}
            disabled={control.tokens === null || control.saving}
            inputMode="text"
            onChange={(e) => { setDraft(e.target.value); setError(null); }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); void submit(); }
              if (e.key === 'Escape') { e.preventDefault(); setDraft(null); setError(null); }
            }}
            aria-invalid={error !== null}
            aria-describedby="general-context-limit-hint"
            className="w-16 rounded border border-border bg-surface-2 px-1.5 py-0.5 text-right text-xs tabular-nums outline-none focus:border-primary"
          />
          <button
            type="button"
            disabled={draft === null || control.saving}
            onClick={() => void submit()}
            className="h-6 rounded-md bg-primary px-2 text-[11px] font-medium text-primary-foreground disabled:opacity-40"
          >
            {control.saving ? <Loader2 className="size-3 motion-safe:animate-spin" aria-hidden="true" /> : t('compact.generalLimitSave')}
          </button>
        </div>
      </div>
      <p id="general-context-limit-hint" className={cn('text-[11px]', error ? 'text-destructive' : 'text-muted-foreground')} role={error ? 'alert' : undefined}>
        {error ?? t('compact.generalLimitHint', { pct: thresholdPct })}
      </p>
    </div>
  );
}

function CompactStatus({ compaction }: Pick<Actions, 'compaction'>) {
  const op = compaction.operation;
  if (compaction.failure) {
    return (
      <p role="alert" className="mx-1 mb-1 rounded-md bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive">
        {compaction.failure}
      </p>
    );
  }
  if (!op) return null;
  const running = isRunning(op);
  const failed = op.phase === 'error';
  return (
    <div
      role="status"
      aria-live="polite"
      data-compact-phase={op.phase}
      className={cn('mx-1 mb-1 space-y-1.5 rounded-md px-2 py-1.5 text-[11px]', failed ? 'bg-destructive/10 text-destructive' : 'bg-muted/50 text-foreground')}
    >
      <div className="flex items-center gap-1.5">
        {running && <Loader2 className="size-3 shrink-0 motion-safe:animate-spin" aria-hidden="true" />}
        <span className="min-w-0 [overflow-wrap:anywhere]">{compactPhaseLabel(op)}</span>
      </div>
      {!failed && (
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(compactProgress(op) * 100)}
          className="h-1 overflow-hidden rounded-full bg-muted"
        >
          <div className="h-full rounded-full bg-primary transition-[width] duration-500" style={{ width: `${compactProgress(op) * 100}%` }} />
        </div>
      )}
    </div>
  );
}

/**
 * What the gauge opens: the window in detail, the LLM it belongs to, the
 * mission's tokens, and compaction one click away — with its progress while
 * it runs. Rendered inside the menu; exported for tests.
 */
export function ContextGaugePanel({ info, ...actions }: { info: GaugeInfo } & Actions) {
  const { compaction, nativeCompact, thinking, onCompact, onCompactElsewhere, onOpenTarget, limitControl } = actions;
  const op = compaction.operation;
  const target = op?.phase === 'done' && op.mode === 'fork' ? op.targetMissionId : null;
  const busy = compaction.starting || isRunning(compaction.operation);
  // Refused by the daemon while the agent answers: said before the click.
  const waitTurn = nativeCompact && thinking && !busy;
  const hint = waitTurn ? t('compact.turnInFlight') : nativeCompact ? t('compact.hintNative') : t('compact.hintFork');
  return (
    <>
      <GaugeDetails info={info} />
      {limitControl && <GeneralLimitField control={limitControl} thresholdPct={info.handoff?.thresholdPct} />}
      <CompactStatus compaction={compaction} />
      {target && onOpenTarget && (
        <DropdownMenuItem onSelect={() => onOpenTarget(target)} className="mx-1 cursor-pointer text-[11px]">
          {t('compact.openNewConversation')}
        </DropdownMenuItem>
      )}
      {(onCompact || onCompactElsewhere) && (
        <div className="space-y-1.5 px-1 pb-1 pt-1">
          {onCompact && !busy && (waitTurn || !nativeCompact) && (
            <p className="px-1 text-[11px] text-muted-foreground" data-compact-hint="">{hint}</p>
          )}
          <div className="flex items-center justify-between gap-2">
            {onCompactElsewhere ? (
              <DropdownMenuItem
                onSelect={onCompactElsewhere}
                disabled={busy}
                className="h-7 cursor-pointer px-2 text-[11px] text-muted-foreground focus:text-foreground"
              >
                {t('compact.otherModel')}
              </DropdownMenuItem>
            ) : <span />}
            {onCompact && (
              <DropdownMenuItem
                // The menu stays open: the progress lives in it.
                onSelect={(e) => { e.preventDefault(); if (!busy && !waitTurn) onCompact(); }}
                disabled={busy || waitTurn}
                title={hint}
                data-compact-action=""
                className="h-7 shrink-0 cursor-pointer gap-1.5 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground focus:bg-primary/90 focus:text-primary-foreground [&>svg]:size-3.5"
              >
                {busy
                  ? <Loader2 className="motion-safe:animate-spin" aria-hidden="true" />
                  : <Minimize2 aria-hidden="true" />}
                {busy ? t('compact.running') : t('compact.actionNative')}
              </DropdownMenuItem>
            )}
          </div>
        </div>
      )}
    </>
  );
}

/**
 * The context-window gauge and its panel. `onCompact` null = read-only agent:
 * the panel informs, it offers nothing.
 */
export function ContextGaugeMenu({
  trigger,
  info,
  ...actions
}: {
  trigger: ReactNode;
  info: GaugeInfo;
} & Actions) {
  return (
    // Non-modal: a modal menu traps the focus and locks the pointer on <body>
    // while it closes, and the dialog it opens does the same. The two fight
    // over the focus and the lock is never released (TIM-0035).
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        side="top"
        collisionPadding={8}
        className="w-[min(17.5rem,calc(100vw-1rem))] p-1"
      >
        <ContextGaugePanel info={info} {...actions} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
