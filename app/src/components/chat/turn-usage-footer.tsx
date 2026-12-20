'use client';

/**
 * One line under an agent answer: provider, model used, tokens, and the cost
 * of a provider paid by the piece. Unknown figures stay a dash — never 0 or "$0.00".
 */

import React from 'react';
import { paidPerUse, useBackendCatalog } from '@/lib/backends';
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
/** The sum of the figures given, `null` when none is (a lone 0 stays 0). */
function inputTotal(...figures: Array<number | null>): number | null {
  const known = figures.filter((n): n is number => n !== null);
  return known.length ? known.reduce((a, b) => a + b, 0) : null;
}

export function turnUsageView(value: unknown): TurnUsageView | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const num = (n: unknown): number | null => (typeof n === 'number' ? n : null);
  const str = (s: unknown): string | null => (typeof s === 'string' && s ? s : null);
  return {
    backend: str(v.backend),
    usedModel: str(v.used_model),
    // Everything the model read this turn: with prompt caching, `input_tokens`
    // is only the uncached tail, so a 100k-token turn showed as "4 in".
    inputTokens: inputTotal(num(v.input_tokens), num(v.cached_read_tokens), num(v.cache_write_tokens)),
    outputTokens: num(v.output_tokens),
    costUsd: num(v.cost_usd),
  };
}

/** What a `result` adds to the totals of the conversation. The second failed
 *  `result` of a turn (`timon_echo`) restates a turn already added. */
export function resultFigures(payload: Record<string, unknown>): { cost: number; inT: number; outT: number } {
  if (payload.timon_echo === true) return { cost: 0, inT: 0, outT: 0 };
  const turn = turnUsageView(payload.timon_turn_usage);
  return {
    cost: turn?.costUsd ?? 0,
    inT: turn?.inputTokens ?? 0,
    outT: turn?.outputTokens ?? 0,
  };
}

/** Figures of a mission: what its thread added up misses the turns nobody could
 *  attribute, the daemon's row may be older. Both are floors: the higher one. */
export function missionFigures(
  stats: { tok: number; cost: number },
  row: { total_cost_usd?: number | null; tokens_in?: number | null; tokens_out?: number | null } | null,
): { cost: number | null; tokens: number | { in: number | null; out: number | null } | null } {
  const stored = row?.total_cost_usd ?? null;
  const tokens = { in: row?.tokens_in ?? null, out: row?.tokens_out ?? null };
  const known = tokens.in !== null || tokens.out !== null;
  return {
    cost: stats.cost > (stored ?? 0) ? stats.cost : stored,
    tokens: stats.tok > (tokens.in ?? 0) + (tokens.out ?? 0) ? stats.tok : known ? tokens : null,
  };
}

/** Sum of what is known; null when nothing is, or when a zero is all that is known. */
export function sumKnown(values: Array<number | null>): number | null {
  const known = values.filter((n): n is number => n !== null);
  const sum = known.reduce((s, n) => s + n, 0);
  return known.length === 0 || (sum === 0 && known.length < values.length) ? null : sum;
}

type UsageRow = { role: string; turn?: number; turnUsage?: TurnUsageView; usageOnly?: boolean };

/** Puts the usage under the last bubble of its turn. `steered`: the stop already
 *  counted the turn over. `orphan` makes the row that carries it when the turn has
 *  no bubble here: it said nothing, or is on an older page (`foldOrphanUsage`). */
export function attachTurnUsage<T extends UsageRow & { id: string }>(
  rows: T[], usage: TurnUsageView, at: { turn: number; steered?: boolean; mediaId?: string | null }, orphan: () => T,
): T[] {
  const last = (turn: number): number => rows.map((row) => row.role === 'agent' && row.turn === turn).lastIndexOf(true);
  let index = at.mediaId ? rows.findIndex((row) => row.id === at.mediaId) : last(at.turn);
  if (index < 0 && at.steered) index = last(at.turn - 1);
  if (index >= 0) return rows.map((row, i) => (i === index ? { ...row, turnUsage: usage } : row));
  const known = [usage.inputTokens, usage.outputTokens, usage.costUsd].some((n) => n !== null);
  if (!known && rows.some((row) => row.role === 'agent' || row.role === 'user' || row.usageOnly)) return rows;
  return [...rows, { ...orphan(), turnUsage: usage, usageOnly: true }];
}

/** Gives a usage row at the head of `current` to the answer that ends `older`. */
export function foldOrphanUsage<T extends UsageRow>(older: T[], current: T[]): { older: T[]; current: T[] } {
  const row = current.find((r) => r.usageOnly || r.role === 'agent' || r.role === 'user');
  const index = older.map((r) => r.role === 'agent' || r.role === 'user').lastIndexOf(true);
  const answer = older[index];
  if (!row?.usageOnly || !answer || answer.role !== 'agent' || answer.turnUsage) return { older, current };
  return {
    older: older.map((r, i) => (i === index ? { ...r, turnUsage: row.turnUsage } : r)),
    current: current.filter((r) => r !== row),
  };
}

/** Compact footer painted under an agent bubble when the turn reported usage. */
export function TurnUsageFooter({ usage }: { usage: TurnUsageView }) {
  return <TurnUsageLine usage={usage} showCost={paidPerUse(useBackendCatalog(), usage.backend)} />;
}

/** The line itself. `showCost`: the provider is paid by the piece; on a plan the figure is no money spent. */
export function TurnUsageLine({ usage, showCost }: { usage: TurnUsageView; showCost: boolean }) {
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
      {showCost && (
        <>
          <span aria-hidden="true">·</span>
          <span>{cost}</span>
        </>
      )}
    </div>
  );
}
