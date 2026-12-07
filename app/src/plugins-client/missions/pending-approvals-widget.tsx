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
 * Load: the card events (`pending-permission-events.ts`) say when to read
 * again, so the poll only catches a missed event, once a minute. The open
 * cards are in the daemon's memory; the mission list is asked for running
 * missions only, the one status a card can wait in.
 */

import { ChatLink } from '@/components/chat/chat-link';
import { useChatRail } from '@/components/chat/chat-rails';
import { Tile } from '@/components/tile';
import type { WidgetProps } from '@/components/widget-host/widget-props';
import { effectiveProject, useBoardProject } from '@/lib/board-project';
import { chatHref } from '@/lib/chat-island-params';
import { formatElapsed } from '@/lib/elapsed';
import { t } from '@/lib/i18n';
import { subscribePendingPermissionChanges } from '@/lib/pending-permission-events';
import { pendingApprovalRows, type ApprovalCard, type ApprovalMission, type PendingApprovalRow } from '@/lib/pending-approvals';
import { sharedGet } from '@/lib/shared-read';
import { cn } from '@/lib/utils';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { apiErrorMessage } from '@/lib/api-error';
import { pendingRuleProposalRows } from '@/lib/pending-rule-proposals';
import { sseOn } from '@/lib/sse-stream';
import { acceptedLine, decisionUrl, proposalAudience, type MemoryProposal } from '../memory/proposal-view';

const POLL_MS = 60_000;

/** A pending proposal as the memory overview lists it. */
type WaitingRule = MemoryProposal & { kind: string; ts: string };

export function PendingApprovalsWidget({ handle, className }: WidgetProps) {
  const [missions, setMissions] = useState<ApprovalMission[]>([]);
  const [cards, setCards] = useState<ApprovalCard[]>([]);
  const [rules, setRules] = useState<WaitingRule[]>([]);
  const [agentProjects, setAgentProjects] = useState<ReadonlyMap<string, string | null>>(new Map());
  const [now, setNow] = useState(() => Date.now());

  // In a chat's rail the conversation's project decides, then the board's;
  // anywhere else every project is shown.
  const slug = effectiveProject(useChatRail()?.slug ?? null, useBoardProject(), null);

  useEffect(() => {
    if (!slug) return;
    let alive = true;
    void (async () => {
      try {
        const res = await sharedGet('/api/ui/agents');
        if (!res.ok) return;
        const body = (await res.json()) as { agents?: { name: string; project?: string | null }[] };
        if (alive) setAgentProjects(new Map((body.agents ?? []).map((a) => [a.name, a.project ?? null])));
      } catch { /* no mapping: a chosen project shows nothing until the next read */ }
    })();
    return () => { alive = false; };
  }, [slug]);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refreshRules() {
      try {
        const r = await fetch('/api/ui/memory/overview', { cache: 'no-store' });
        // No memory access (or the module off): no rule row, the permissions still show.
        if (!r.ok) { if (alive) setRules([]); return; }
        const j = (await r.json()) as { proposals?: WaitingRule[] };
        if (alive) setRules(j.proposals ?? []);
      } catch { /* the list keeps its last state */ }
    }
    async function refresh() {
      void refreshRules();
      try {
        const [pr, mr] = await Promise.all([
          fetch('/api/ui/permissions', { cache: 'no-store' }),
          fetch('/api/ui/missions?status=running&limit=200', { cache: 'no-store' }),
        ]);
        if (!pr.ok || !mr.ok) return;
        const pj = (await pr.json()) as { pending?: ApprovalCard[] };
        const mj = (await mr.json()) as { missions?: ApprovalMission[] };
        if (!alive) return;
        setCards(pj.pending ?? []);
        setMissions(mj.missions ?? []);
        setNow(Date.now());
      } catch { /* the list keeps its last state */ }
    }
    void refresh();
    const poll = setInterval(() => { void refresh(); }, POLL_MS);
    // A card resolved and the next one raised arrive together: one read per burst.
    const stop = subscribePendingPermissionChanges(() => {
      clearTimeout(timer);
      timer = setTimeout(() => { void refresh(); }, 250);
    });
    // A rule proposed or decided anywhere moves its "Need you" card.
    const stopRules = sseOn('notifications_changed', () => { void refreshRules(); });
    return () => {
      alive = false;
      clearInterval(poll);
      clearTimeout(timer);
      stop();
      stopRules();
    };
  }, []);

  const rows = useMemo(() => pendingApprovalRows(missions, cards, agentProjects, slug), [missions, cards, agentProjects, slug]);
  const ruleRows = useMemo(() => pendingRuleProposalRows(rules, agentProjects, slug), [rules, agentProjects, slug]);
  const total = rows.length + ruleRows.length;
  const waiting = total > 0;

  const decide = useCallback(async (p: WaitingRule, action: 'accept' | 'reject') => {
    try {
      const r = await fetch(decisionUrl(p), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }),
      });
      const j = (await r.json().catch(() => ({}))) as { changed?: boolean };
      if (!r.ok) throw new Error(apiErrorMessage(j, { status: r.status }));
      if (j.changed === false) toast.info(t('memoryPage.alreadyDecided'));
      else toast.success(action === 'accept' ? acceptedLine(p) : t('memoryPage.rejected'));
    } catch (e) { toast.error((e as Error).message); }
    // Decided or refused, the row shows what is there now.
    setRules((list) => list.filter((x) => x.id !== p.id));
    try {
      const r = await fetch('/api/ui/memory/overview', { cache: 'no-store' });
      if (r.ok) setRules(((await r.json()) as { proposals?: WaitingRule[] }).proposals ?? []);
    } catch { /* the next ping reads it */ }
  }, []);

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
      data-waiting-on-you={waiting ? String(total) : '0'}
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
        <p className="px-1 py-3 text-center text-[11px] text-muted-foreground">{t('cockpit.pendingApprovals.none')}</p>
      )}
    </Tile>
  );
}

function ApprovalRow({ row, now }: { row: PendingApprovalRow; now: number }) {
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

function RuleProposalRow({ p, now, onDecide }: { p: WaitingRule & { since: number }; now: number; onDecide: (action: 'accept' | 'reject') => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const run = (action: 'accept' | 'reject') => async () => {
    setBusy(true);
    try { await onDecide(action); } finally { setBusy(false); }
  };
  return (
    <li className="rounded-xl border border-border/60 bg-card/70 px-3 py-2" data-rule-proposal={p.id}>
      <div className="flex items-center gap-2">
        <span className="size-1.5 flex-none rounded-full bg-[hsl(var(--warning))]" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{t('cockpit.pendingApprovals.rule', { audience: proposalAudience(p) })}</span>
        <span className="flex-none text-[10.5px] tabular-nums text-muted-foreground" title={t('cockpit.pendingApprovals.waitingFor')}>
          {formatElapsed(now - p.since)}
        </span>
      </div>
      <p className="mt-0.5 line-clamp-3 text-[11px] text-muted-foreground" title={p.text}>{p.text}</p>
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
