'use client';

/**
 * "Waiting on you": the missions whose permission card is still open, the
 * longest wait first. A row opens that mission's chat, where the card is
 * allowed or denied; the widget decides no permission (the owner's choice of
 * 29/11/2026: no buttons for those, no pop-up).
 *
 * The memory rule proposals wait here too, each with Accept and Refuse (the
 * owner's choice of 06/12/2026, C17): a rule needs no conversation to be
 * judged, and on the memory page alone nobody found it. A decision taken
 * anywhere else rings `notifications_changed`, which reads the list again.
 *
 * The reads and their refresh are shared (`waiting-reads.ts`).
 */

import { ChatLink } from '@/components/chat/chat-link';
import { useChatRail } from '@/components/chat/chat-rails';
import { Tile } from '@/components/tile';
import { usePlacedWidgetIds } from '@/components/widget-host/widget-host';
import type { WidgetProps } from '@/components/widget-host/widget-props';
import { boardFilter, boardFilterSlug, useBoardScope } from '@/lib/board-project';
import { chatHref } from '@/lib/chat-island-params';
import { formatElapsed } from '@/lib/elapsed';
import { t } from '@/lib/i18n';
import { waitingCoveredByNeedsYou } from '@/lib/needs-you';
import { pendingApprovalRows, type PendingApprovalRow } from '@/lib/pending-approvals';
import { useAgentProjects } from '@/lib/use-agent-projects';
import { cn } from '@/lib/utils';
import { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { pendingRuleProposalRows } from '@/lib/pending-rule-proposals';
import { adviserReasonOf, proposalAudience } from '../memory/proposal-view';
import { usePendingPermissions, useRuleProposals, type WaitingRule } from './waiting-reads';

export function PendingApprovalsWidget({ handle, className }: WidgetProps) {
  const permissions = usePendingPermissions();
  const { missions, cards, readAt } = permissions;
  const { rules, decide, source: rulesSource } = useRuleProposals();
  const [ticked, setNow] = useState(() => Date.now());
  const now = Math.max(ticked, readAt);
  const loading = permissions.source === 'loading' || rulesSource === 'loading';

  // In a chat's rail the conversation's project decides, then the board's;
  // anywhere else every project is shown. A board waiting for a new project
  // still shows every card: what waits on the person is never hidden, and no
  // existing project is "the" project of a card yet.
  const slug = boardFilterSlug(boardFilter(useChatRail()?.slug ?? null, useBoardScope()));
  const agentProjects = useAgentProjects(slug);
  // Needs you already lists the same permission cards and rule proposals: when
  // both tiles are on the layout, this one stays but does not repeat them.
  const covered = waitingCoveredByNeedsYou(usePlacedWidgetIds());

  const rows = useMemo(
    () => (covered ? [] : pendingApprovalRows(missions, cards, agentProjects, slug)),
    [covered, missions, cards, agentProjects, slug],
  );
  const ruleRows = useMemo(
    () => (covered ? [] : pendingRuleProposalRows(rules, agentProjects, slug)),
    [covered, rules, agentProjects, slug],
  );
  const total = rows.length + ruleRows.length;
  const waiting = total > 0;

  // The waiting times move while something waits, and only then.
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [waiting]);

  return (
    <Tile
      title={t('cockpit.pendingApprovals.title')}
      subtitle={waiting ? String(total) : null}
      actions={handle}
      data-waiting-on-you={loading ? 'loading' : waiting ? String(total) : '0'}
      data-waiting-covered={covered ? '1' : '0'}
      className={cn(
        waiting && 'border-[hsl(var(--warning))] bg-[hsl(var(--warning)/0.12)] shadow-[0_0_0_1px_hsl(var(--warning)/0.35)]',
        className,
      )}
      bodyClassName="p-3"
    >
      {waiting ? (
        <ul className="pointer-events-auto flex flex-1 flex-col gap-2 overflow-y-auto pr-1 scrollbar-none">
          {rows.map((row) => <ApprovalRow key={row.missionId} row={row} now={now} />)}
          {ruleRows.map((p) => <RuleProposalRow key={`rule-${p.id}`} p={p} now={now} onDecide={(a) => decide(p, a)} />)}
        </ul>
      ) : (
        <p className="px-1 py-3 text-center text-[11px] text-muted-foreground">
          {t(covered ? 'cockpit.pendingApprovals.coveredByNeedsYou'
            : loading ? 'cockpit.pendingApprovals.loading' : 'cockpit.pendingApprovals.none')}
        </p>
      )}
    </Tile>
  );
}

export function ApprovalRow({ row, now }: { row: PendingApprovalRow; now: number }) {
  const what = row.tool ?? t('cockpit.pendingApprovals.unknownTool');
  return (
    <li>
      <ChatLink
        href={chatHref(row.agent, row.missionId)}
        title={t('cockpit.pendingApprovals.open')}
        className="block rounded-xl border border-border/60 bg-card/70 px-3 py-2 transition-colors hover:border-primary/60 hover:bg-card/90"
      >
        <div className="flex items-center gap-2">
          <span className="size-1.5 flex-none rounded-full bg-[hsl(var(--warning))]" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{row.agent}</span>
          <span className="flex-none text-[10.5px] tabular-nums text-muted-foreground" title={t('cockpit.pendingApprovals.waitingFor')}>
            {formatElapsed(now - row.since)}
          </span>
        </div>
        <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
          {row.count > 1 ? t('cockpit.pendingApprovals.toolMore', { tool: what, count: row.count - 1 }) : what}
          {row.title ? ` · ${row.title}` : ''}
        </p>
      </ChatLink>
    </li>
  );
}

export function RuleProposalRow({ p, now, onDecide }: { p: WaitingRule & { since: number }; now: number; onDecide: (action: 'accept' | 'reject') => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const run = (action: 'accept' | 'reject') => async () => {
    setBusy(true);
    try { await onDecide(action); } finally { setBusy(false); }
  };
  const text = p.textDe || p.text;
  const reason = adviserReasonOf(p);
  return (
    <li className="rounded-xl border border-border/60 bg-card/70 px-3 py-2" data-rule-proposal={p.id}>
      <button
        type="button"
        className="block w-full cursor-pointer text-left"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span className="flex items-center gap-2">
          <span className="size-1.5 flex-none rounded-full bg-[hsl(var(--warning))]" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{t('cockpit.pendingApprovals.rule', { audience: proposalAudience(p) })}</span>
          <span className="flex-none text-[10.5px] tabular-nums text-muted-foreground" title={t('cockpit.pendingApprovals.waitingFor')}>
            {formatElapsed(now - p.since)}
          </span>
        </span>
        <span className={cn('mt-0.5 block whitespace-pre-wrap text-[11px] text-muted-foreground', !open && 'line-clamp-3')}>{text}</span>
        {reason && (
          <span className={cn('mt-0.5 block text-[10.5px] text-muted-foreground', !open && 'line-clamp-2')}>
            {t('cockpit.pendingApprovals.why', { reason })}
          </span>
        )}
      </button>
      {p.stale && <p className="mt-0.5 text-[10.5px] text-destructive">{t('memoryPage.proposalStale')}</p>}
      <div className="mt-1.5 flex gap-1.5">
        <Button size="sm" variant="outline" className="h-6 px-2 text-[10.5px]" disabled={busy || p.stale} onClick={run('accept')}>
          {t('cockpit.pendingApprovals.accept')}
        </Button>
        <Button size="sm" variant="ghost" className="h-6 px-2 text-[10.5px] text-muted-foreground" disabled={busy} onClick={run('reject')}>
          {t('cockpit.pendingApprovals.refuse')}
        </Button>
      </div>
    </li>
  );
}
