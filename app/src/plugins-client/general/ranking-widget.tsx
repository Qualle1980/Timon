'use client';

/**
 * "Ranking": agents and models compared over the last weeks (daemon
 * `GET /api/evaluations/ranking`), and per role how the average score moved
 * from week to week (`GET /api/evaluations/trend`). The person places the card.
 * The daemon decides the order. A group with too few jobs says so instead of
 * showing figures, and a figure nobody measured is left out.
 */

import { Tile } from '@/components/tile';
import type { WidgetProps } from '@/components/widget-host/widget-props';
import { t } from '@/lib/i18n';
import { dateTimeFormat } from '@/lib/intl';
import { useCallback, useEffect, useState } from 'react';
import { costText, durationText, scoreWordText, type EvaluationRole } from './evaluation-view';
import {
  parseEvaluationRanking,
  parseEvaluationTrend,
  shownBuckets,
  type EvaluationRanking,
  type EvaluationTrend,
  type RankingGroup,
  type TrendBucket,
} from './ranking-view';

const POLL_MS = 60_000;
const E = 'cockpit.evaluation';
const K = 'cockpit.ranking';

/** "6 jobs", for the General "6 plans". */
function countText(role: EvaluationRole, count: number): string {
  return role === 'general' ? t(`${K}.plans`, { count }) : t(`${K}.jobs`, { count });
}

function GroupRow({ role, group, minEvaluated }: { role: EvaluationRole; group: RankingGroup; minEvaluated: number }) {
  // Only a job's builder has a recorded model; for the others its absence is no gap.
  const model = group.model ?? (role === 'builder' ? t(`${K}.unknownModel`) : null);
  const word = scoreWordText(null, group.averageScore);
  const figures = [
    group.withoutRework ? t(`${E}.withoutRework`, { count: group.withoutRework.count, of: group.withoutRework.of }) : null,
    group.averageDurationMs !== null ? t(`${K}.duration`, { duration: durationText(group.averageDurationMs) }) : null,
    group.averageCostUsd !== null ? t(`${K}.cost`, { cost: costText(group.averageCostUsd) }) : null,
  ].filter((line): line is string => line !== null);
  return (
    <li className="flex flex-col gap-0.5 rounded-xl bg-card/70 px-3 py-2 text-[12px]">
      <span className="flex flex-wrap items-baseline gap-x-2">
        <span className="min-w-0 truncate font-medium">{group.agentName ?? t(`${K}.unknownAgent`)}</span>
        {model ? <span className="min-w-0 truncate text-[11px] text-muted-foreground">{model}</span> : null}
      </span>
      {group.tooLittleData || group.averageScore === null ? (
        <span className="text-[11px] tabular-nums text-muted-foreground">
          {`${countText(role, group.evaluated)} · ${t(`${K}.tooLittle`, { min: minEvaluated })}`}
        </span>
      ) : (
        <>
          <span className="tabular-nums">
            {t(`${K}.average`, { score: Math.round(group.averageScore) })}
            {word ? ` · ${word}` : ''}
            {` · ${countText(role, group.evaluated)}`}
          </span>
          {figures.map((line) => (
            <span key={line} className="text-[11px] tabular-nums text-muted-foreground">{line}</span>
          ))}
        </>
      )}
    </li>
  );
}

/** One week: its first day, a bar of the average on 0 to 100, and the same figure in words. */
function TrendRow({ role, bucket }: { role: EvaluationRole; bucket: TrendBucket }) {
  const day = dateTimeFormat({ day: 'numeric', month: 'short' });
  const score = bucket.averageScore;
  const value = bucket.evaluated === 0
    ? t(`${K}.noneThatWeek`)
    : `${score === null ? t(`${E}.noScore`) : t(`${K}.average`, { score: Math.round(score) })} · ${countText(role, bucket.evaluated)}`;
  return (
    <li className="flex flex-col gap-1" title={`${day.format(bucket.from)} – ${day.format(bucket.to)}: ${value}`}>
      <span className="flex flex-wrap items-baseline justify-between gap-x-2 text-[11px] tabular-nums">
        <span className="text-muted-foreground">{t(`${K}.weekFrom`, { date: day.format(bucket.from) })}</span>
        <span>{value}</span>
      </span>
      {score !== null ? (
        <span className="block h-1.5 overflow-hidden rounded-full bg-primary/15" aria-hidden="true">
          <span className="block h-full rounded-full bg-primary" style={{ width: `${Math.min(100, Math.max(0, score))}%` }} />
        </span>
      ) : null}
    </li>
  );
}

export function RankingPanel({ ranking, trend, failed }: {
  ranking: EvaluationRanking | null;
  /** Null while it is read, or when the daemon gave none: the ranking stands without it. */
  trend: EvaluationTrend | null;
  /** The daemon did not answer with a ranking. */
  failed: boolean;
}) {
  const sentence = (text: string) => <p className="px-1 py-3 text-center text-[11px] text-muted-foreground">{text}</p>;
  if (failed && !ranking) return sentence(t(`${K}.unavailable`));
  if (!ranking) return null;
  if (!ranking.enabled) return sentence(t(`${E}.off`));
  const sections = ranking.roles
    .map(({ role, groups }) => ({
      role,
      groups,
      buckets: shownBuckets(trend?.roles.find((r) => r.role === role)?.buckets ?? []),
    }))
    .filter(({ groups, buckets }) => groups.length > 0 || buckets.length > 0);
  if (sections.length === 0) return sentence(t(`${E}.empty`));
  return (
    <div className="pointer-events-auto flex flex-1 flex-col gap-3 overflow-y-auto pr-1 scrollbar-none">
      <div className="flex flex-wrap items-baseline gap-x-2 px-1 text-[11px] text-muted-foreground">
        <span className="tabular-nums">{t(`${K}.window`, { days: ranking.windowDays })}</span>
        {ranking.trial ? (
          <span className="rounded-md bg-amber-500/15 px-1.5 text-[10.5px] font-medium text-foreground" title={t(`${E}.trialHint`)}>
            {t(`${E}.trial`)}
          </span>
        ) : null}
      </div>
      {sections.map(({ role, groups, buckets }) => (
        <section key={role} className="flex flex-col gap-2">
          <h3 className="px-1 text-[12px] font-medium">{t(`${K}.role.${role}`)}</h3>
          {groups.length > 0 ? (
            <ol className="flex flex-col gap-2">
              {groups.map((group) => (
                <GroupRow
                  key={JSON.stringify([group.agentName, group.model])}
                  role={role}
                  group={group}
                  minEvaluated={ranking.minEvaluated}
                />
              ))}
            </ol>
          ) : null}
          {buckets.length > 0 ? (
            <div className="flex flex-col gap-1.5 rounded-xl bg-card/70 px-3 py-2">
              <h4 className="text-[11px] font-medium">{t(`${K}.trend`)}</h4>
              <ol className="flex flex-col gap-1.5">
                {buckets.map((bucket) => <TrendRow key={bucket.from} role={role} bucket={bucket} />)}
              </ol>
            </div>
          ) : null}
        </section>
      ))}
    </div>
  );
}

async function readParsed<T>(path: string, parse: (body: unknown) => T | null): Promise<T | null> {
  try {
    const res = await fetch(path, { cache: 'no-store' });
    const body: unknown = await res.json().catch(() => null);
    return res.ok ? parse(body) : null;
  } catch { return null; }
}

export function RankingWidget({ handle, className }: WidgetProps) {
  const [ranking, setRanking] = useState<EvaluationRanking | null>(null);
  const [trend, setTrend] = useState<EvaluationTrend | null>(null);
  const [failed, setFailed] = useState(false);

  const read = useCallback(async () => {
    const [nextRanking, nextTrend] = await Promise.all([
      readParsed('/api/ui/evaluations/ranking', parseEvaluationRanking),
      readParsed('/api/ui/evaluations/trend', parseEvaluationTrend),
    ]);
    // One missed answer keeps the figures already on screen.
    if (nextRanking) setRanking(nextRanking);
    if (nextTrend) setTrend(nextTrend);
    setFailed(nextRanking === null);
  }, []);

  useEffect(() => {
    void read();
    const timer = setInterval(() => { void read(); }, POLL_MS);
    return () => { clearInterval(timer); };
  }, [read]);

  return (
    <Tile title={t(`${K}.title`)} actions={handle} className={className} bodyClassName="p-3">
      <RankingPanel ranking={ranking} trend={trend} failed={failed} />
    </Tile>
  );
}
