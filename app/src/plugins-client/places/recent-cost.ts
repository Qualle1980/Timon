/**
 * What the work cost today and over the last seven days, beside the top
 * bar's places. Read from `/api/ui/usage/recent`; the figures are the known
 * costs of finished turns, all backends together.
 */
import { useEffect, useState } from 'react';

export type CostTotal = { turns: number; cost_usd: number | null; unknown_cost_turns: number };
export type RecentCost = { day: CostTotal; week: CostTotal };

/** Read again every minute: a turn's cost lands when the turn ends. */
const REFRESH_MS = 60_000;

/** A dollar figure for the top bar: cents under 100 $, whole dollars above; `null` when nothing is known. */
export function costLabel(total: CostTotal | null | undefined): string | null {
  if (!total || total.cost_usd === null) return null;
  const value = total.cost_usd;
  return value >= 100 ? `$${Math.round(value)}` : `$${value.toFixed(2)}`;
}

/** True when some turns of the span reported no cost: the figure is then a lower bound. */
export function costIsPartial(total: CostTotal | null | undefined): boolean {
  return !!total && total.unknown_cost_turns > 0;
}

function isTotal(value: unknown): value is CostTotal {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.turns === 'number' && typeof v.unknown_cost_turns === 'number'
    && (v.cost_usd === null || typeof v.cost_usd === 'number');
}

/** The daemon's answer, or `null` when it is not the expected shape. */
export function parseRecentCost(body: unknown): RecentCost | null {
  if (!body || typeof body !== 'object') return null;
  const { day, week } = body as Record<string, unknown>;
  return isTotal(day) && isTotal(week) ? { day, week } : null;
}

export function useRecentCost(): RecentCost | null {
  const [cost, setCost] = useState<RecentCost | null>(null);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch('/api/ui/usage/recent', { cache: 'no-store' });
        if (!r.ok) return;
        const parsed = parseRecentCost(await r.json());
        if (alive && parsed) setCost(parsed);
      } catch {
        // Offline or daemon restarting: keep the last figures, the next tick retries.
      }
    };
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  return cost;
}
