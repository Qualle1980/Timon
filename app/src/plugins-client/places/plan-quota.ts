/**
 * How much of the plan is used, beside the top bar's places: the 5-hour window and the week, in
 * percent, as the provider reports them. Read from `/api/ui/usage` without a backend, which is the
 * install's default one. A provider that reports no quota answers `supported: false`: there the
 * cost of the work is what can be shown (`recent-cost.ts`).
 */
import { useEffect, useState } from 'react';
import { interpretUsageResponse } from '@/lib/account-usage';

export type PlanQuota =
  | { kind: 'quota'; backend: string; fiveHours: number | null; week: number | null }
  /** No plan quota exists for this backend. */
  | { kind: 'none' };

/** The daemon caches the provider's answer for a minute. */
const REFRESH_MS = 60_000;

function percentOf(window: unknown): number | null {
  const value = (window as { utilization?: unknown } | null | undefined)?.utilization;
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
}

/** The answer as a quota; null when it says nothing (signed out, a failed read): nothing is made up. */
export function parsePlanQuota(status: number, body: unknown): PlanQuota | null {
  const view = interpretUsageResponse(status, body);
  if (view.kind === 'unsupported') return { kind: 'none' };
  if (view.kind !== 'ok') return null;
  const { backend, windows } = body as { backend?: unknown; windows?: Record<string, unknown> | null };
  return {
    kind: 'quota',
    backend: typeof backend === 'string' ? backend : '',
    fiveHours: percentOf(windows?.five_hour),
    week: percentOf(windows?.seven_day),
  };
}

export function usePlanQuota(): PlanQuota | null {
  const [quota, setQuota] = useState<PlanQuota | null>(null);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch('/api/ui/usage', { cache: 'no-store' });
        const next = parsePlanQuota(r.status, await r.json().catch(() => null));
        // A failed read keeps the last figures; the next tick asks again.
        if (alive && next) setQuota(next);
      } catch {
        // Offline or daemon restarting: the same.
      }
    };
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  return quota;
}
