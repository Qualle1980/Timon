'use client';

import Link from 'next/link';
import { missionFigures } from './turn-usage-footer';
import { Plus, Tag } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { NewMissionMenu, type NewMissionOptions } from './new-mission-menu';
import type { Agent, MissionSummary } from './chat-types';
import { formatNumber, formatRelativeTime } from '@/lib/intl';
import { t } from '@/lib/i18n';
import { backendLabel, paidPerUse, useBackendCatalog, type BackendName } from '@/lib/backends';

/**
 * The current mission's sheet — extracted verbatim from `MissionInfoPanel`.
 *
 * It was the central block of a fixed rail; it is now a card that the user
 * moves, removes and restores like the others. It no longer paints its own
 * frame: the card gives it one (title included).
 */
export function MissionCard({
  agent,
  agentId,
  missions,
  currentMissionId,
  currentSessionId,
  stats,
  backend,
  model,
  onNew,
  newMission,
}: {
  agent: Agent;
  agentId: string;
  missions: MissionSummary[];
  currentMissionId: string | null;
  currentSessionId: string | null;
  stats: { tok: number; cost: number };
  /** The EFFECTIVE pair of the next turn, the one the composer shows: the
   *  mission's override or the pending choice, never the agent's config
   *  alone, which read Opus on a thread running on another provider. */
  backend: BackendName;
  model: string;
  onNew: () => void;
  newMission?: NewMissionOptions | null;
}) {
  const current = missions.find((m) => m.id === currentMissionId) ?? null;
  const catalog = useBackendCatalog();
  const modelShort = model.replace(/^claude-/, '').replace(/-\d{8}$/, '');
  const figures = missionFigures(stats, current);
  const mergedCost = figures.cost;
  const mergedTokens = figures.tokens === null ? null
    : typeof figures.tokens === 'number' ? formatNumber(figures.tokens)
    : [figures.tokens.in, figures.tokens.out].map((n) => (n === null ? '—' : formatNumber(n))).join(' / ');

  return (
    <div className="p-3">
      <div className="grid grid-cols-[68px_1fr] gap-y-1.5 text-[12px]">
        {current && (
          <>
            <span className="text-muted-foreground">{t('chatSurface.missionCard.id')}</span>
            <span className="truncate tabular-nums text-[11px]">
              {current.id.slice(0, 8)}
            </span>
            <span className="text-muted-foreground">{t('chatSurface.missionCard.status')}</span>
            <span className="text-[11px]">
              {current.running ? 'running' : current.status}
            </span>
            <span className="text-muted-foreground">{t('chatSurface.missionCard.started')}</span>
            <span className="tabular-nums text-[11px]" suppressHydrationWarning>
              {formatRelativeTime(current.started_at)}
            </span>
          </>
        )}
        {mergedCost != null && paidPerUse(catalog, backend) && (
          <>
            <span className="text-muted-foreground">{t('chatSurface.missionCard.cost')}</span>
            <span className="tabular-nums text-[11px]">
              ${mergedCost.toFixed(3)}
            </span>
          </>
        )}
        {mergedTokens && (
          <>
            <span className="text-muted-foreground">{t('chatSurface.missionCard.tokens')}</span>
            <span className="tabular-nums text-[11px]">{mergedTokens}</span>
          </>
        )}
        {currentSessionId && (
          <>
            <span className="text-muted-foreground">{t('chatSurface.missionCard.session')}</span>
            <span
              className="truncate tabular-nums text-[10.5px] text-muted-foreground/80"
              title={currentSessionId}
            >
              {currentSessionId.slice(0, 8)}…
            </span>
          </>
        )}
        <span className="text-muted-foreground">{t('chatSurface.missionCard.provider')}</span>
        <span className="truncate text-[11px]" title={backend}>
          {backendLabel(catalog, backend)}
        </span>
        <span className="text-muted-foreground">{t('chatSurface.missionCard.model')}</span>
        <span className="truncate text-[11px]" title={model}>
          {modelShort}
        </span>
        <span className="text-muted-foreground">{t('chatSurface.missionCard.agent')}</span>
        <span className="truncate text-[11px]">{agent.name}</span>
      </div>
      {!current && (
        <p className="mt-2 text-[11.5px] text-muted-foreground/70">
          {t('chatSurface.missionCard.empty')}
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {current && (
          <NewMissionMenu current={agentId} options={newMission} onNew={onNew}>
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1 px-2 text-[11px]"
            >
              <Plus className="size-3" />
              {t('chatSurface.missionCard.newConversation')}
            </Button>
          </NewMissionMenu>
        )}
        <Button
          asChild
          variant="outline"
          size="sm"
          className="h-7 gap-1 px-2 text-[11px]"
        >
          <Link prefetch={false} href={`/memory?agent=${encodeURIComponent(agentId)}`}>
            <Tag className="size-3" />
            {t('chatSurface.missionCard.memory')}
          </Link>
        </Button>
      </div>
    </div>
  );
}
