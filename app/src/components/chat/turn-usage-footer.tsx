'use client';

/**
 * One line under an agent answer: provider, model used, tokens, cost when
 * known. Unknown figures stay a dash — never 0 or "$0.00".
 */

import React from 'react';
import { t as i18n } from '@/lib/i18n';

export type TurnUsageView = {
  backend: string | null;
  usedModel: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
};

function fmtTokens(n: number | null): string {
  if (n === null) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

function fmtCost(n: number | null): string {
  if (n === null) return '—';
  if (n > 0 && n < 0.0001) return '<$0.0001';
  return `$${n.toFixed(n >= 0.01 || n === 0 ? 2 : 4)}`;
}

/** `timon_turn_usage` of a `result`, as the daemon worked it out; null on a result without one. */
export function turnUsageView(value: unknown): TurnUsageView | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const num = (n: unknown): number | null => (typeof n === 'number' ? n : null);
  const str = (s: unknown): string | null => (typeof s === 'string' && s ? s : null);
  return {
    backend: str(v.backend),
    usedModel: str(v.used_model),
    inputTokens: num(v.input_tokens),
    outputTokens: num(v.output_tokens),
    costUsd: num(v.cost_usd),
  };
}

/** What a `result` adds to the totals of the conversation. The second failed
 *  `result` of a turn (`timon_echo`) restates a turn already added. */
export function resultFigures(payload: Record<string, any>): { cost: number; inT: number; outT: number } {
  if (payload.timon_echo === true) return { cost: 0, inT: 0, outT: 0 };
  const num = (n: unknown): number => (typeof n === 'number' ? n : 0);
  const turn = turnUsageView(payload.timon_turn_usage);
  return {
    cost: turn ? turn.costUsd ?? 0 : num(payload.total_cost_usd),
    inT: turn ? turn.inputTokens ?? 0 : num(payload.usage?.input_tokens),
    outT: turn ? turn.outputTokens ?? 0 : num(payload.usage?.output_tokens),
  };
}

/** What a `result` cost: its turn where the daemon worked it out, null when unknown. */
export function resultCost(payload: Record<string, unknown>): number | null {
  const turn = turnUsageView(payload.timon_turn_usage);
  if (turn) return turn.costUsd;
  return typeof payload.total_cost_usd === 'number' ? payload.total_cost_usd : null;
}

/** Compact footer painted under an agent bubble when the turn reported usage. */
export function TurnUsageFooter({ usage }: { usage: TurnUsageView }) {
  const provider = usage.backend?.trim() || i18n('chatPage.turnUsage.unknownProvider');
  const model = usage.usedModel?.trim() || i18n('chatPage.turnUsage.unknownModel');
  const tokens = i18n('chatPage.turnUsage.tokens', {
    in: fmtTokens(usage.inputTokens),
    out: fmtTokens(usage.outputTokens),
  });
  const cost = i18n('chatPage.turnUsage.cost', { cost: fmtCost(usage.costUsd) });
  return (
    <div
      className="-mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground sm:ml-2.5"
      data-turn-usage=""
    >
      <span>{provider}</span>
      <span aria-hidden="true">·</span>
      <span>{model}</span>
      <span aria-hidden="true">·</span>
      <span>{tokens}</span>
      <span aria-hidden="true">·</span>
      <span>{cost}</span>
    </div>
  );
}
