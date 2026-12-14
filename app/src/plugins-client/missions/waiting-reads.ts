'use client';

/**
 * The reads behind "what waits on the person": the open permission cards of
 * running missions, and the pending memory rule proposals. Shared by the
 * cockpit cards that list them, so each card reads and refreshes the same way.
 *
 * Load: the card events (`pending-permission-events.ts`) say when to read
 * again, so the poll only catches a missed event, once a minute. The open
 * cards are in the daemon's memory; the mission list is asked for running
 * missions only, the one status a card can wait in. A rule decided anywhere
 * rings `notifications_changed`, which reads the proposals again.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { apiErrorMessage } from '@/lib/api-error';
import { t } from '@/lib/i18n';
import { subscribePendingPermissionChanges } from '@/lib/pending-permission-events';
import type { ApprovalCard, ApprovalMission } from '@/lib/pending-approvals';
import { sseOn } from '@/lib/sse-stream';
import { acceptedLine, decisionUrl, type MemoryProposal } from '../memory/proposal-view';

const POLL_MS = 60_000;

/** A pending proposal as the memory overview lists it. */
export type WaitingRule = MemoryProposal & { kind: string; ts: string };

export type PendingPermissions = {
  missions: ApprovalMission[];
  cards: ApprovalCard[];
  /** When the lists were last read (ms); 0 before the first read. */
  readAt: number;
};

/** The running missions and their open permission cards, kept current. */
export function usePendingPermissions(): PendingPermissions {
  const [state, setState] = useState<PendingPermissions>({ missions: [], cards: [], readAt: 0 });

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const [pr, mr] = await Promise.all([
          fetch('/api/ui/permissions', { cache: 'no-store' }),
          fetch('/api/ui/missions?status=running&limit=200', { cache: 'no-store' }),
        ]);
        if (!pr.ok || !mr.ok) return;
        const pj = (await pr.json()) as { pending?: ApprovalCard[] };
        const mj = (await mr.json()) as { missions?: ApprovalMission[] };
        if (!alive) return;
        setState({ cards: pj.pending ?? [], missions: mj.missions ?? [], readAt: Date.now() });
      } catch { /* the list keeps its last state */ }
    }
    void refresh();
    const poll = setInterval(() => { void refresh(); }, POLL_MS);
    // A card resolved and the next one raised arrive together: one read per burst.
    const stop = subscribePendingPermissionChanges(() => {
      clearTimeout(timer);
      timer = setTimeout(() => { void refresh(); }, 250);
    });
    return () => {
      alive = false;
      clearInterval(poll);
      clearTimeout(timer);
      stop();
    };
  }, []);

  return state;
}

export type RuleProposals = {
  rules: WaitingRule[];
  /** Accepts or refuses one proposal, says so in a toast, then reads the list again. */
  decide: (p: WaitingRule, action: 'accept' | 'reject') => Promise<void>;
};

/** The memory rule proposals still pending, kept current. */
export function useRuleProposals(): RuleProposals {
  const [rules, setRules] = useState<WaitingRule[]>([]);

  useEffect(() => {
    let alive = true;
    async function refreshRules() {
      try {
        const r = await fetch('/api/ui/memory/overview', { cache: 'no-store' });
        // No memory access (or the module off): no rule row, the permissions still show.
        if (!r.ok) { if (alive) setRules([]); return; }
        const j = (await r.json()) as { proposals?: WaitingRule[] };
        if (alive) setRules(j.proposals ?? []);
      } catch { /* the list keeps its last state */ }
    }
    void refreshRules();
    // The permission poll used to read the rules too: keep their minute.
    const poll = setInterval(() => { void refreshRules(); }, POLL_MS);
    // A rule proposed or decided anywhere moves its "Need you" card.
    const stopRules = sseOn('notifications_changed', () => { void refreshRules(); });
    return () => {
      alive = false;
      clearInterval(poll);
      stopRules();
    };
  }, []);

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

  return { rules, decide };
}
