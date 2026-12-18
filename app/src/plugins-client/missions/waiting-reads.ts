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
import { splitByAdviser, type AdviserRead } from '@/lib/adviser-view';
import type { NeedsYouSource } from '@/lib/needs-you';
import type { LeftoversNotice, LeftoversPayload } from '@/lib/own-scratch-leftovers';
import type { ApprovalCard, ApprovalMission } from '@/lib/pending-approvals';
import { sseOn } from '@/lib/sse-stream';
import { acceptedLine, decisionUrl, type MemoryProposal } from '../memory/proposal-view';

const POLL_MS = 60_000;

/** A pending proposal as the memory overview lists it. */
export type WaitingRule = MemoryProposal & {
  kind: string;
  ts: string;
  /** German rendering of `text`; absent from an older daemon. */
  textDe?: string | null;
  /** German reason the adviser left this rule to the person; absent from an older daemon. */
  adviserReasonDe?: string | null;
};

export type PendingPermissions = {
  missions: ApprovalMission[];
  cards: ApprovalCard[];
  /** When the lists were last read (ms); 0 before the first read. */
  readAt: number;
  /** `failed` only while no read has answered yet: a later failure keeps the last list. */
  source: NeedsYouSource;
};

/** The running missions and their open permission cards, kept current. */
export function usePendingPermissions(): PendingPermissions {
  const [state, setState] = useState<PendingPermissions>({ missions: [], cards: [], readAt: 0, source: 'loading' });

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const failed = () => { if (alive) setState((s) => (s.source === 'loading' ? { ...s, source: 'failed' } : s)); };
    async function refresh() {
      try {
        const [pr, mr] = await Promise.all([
          fetch('/api/ui/permissions', { cache: 'no-store' }),
          fetch('/api/ui/missions?status=running&limit=200', { cache: 'no-store' }),
        ]);
        if (!pr.ok || !mr.ok) { failed(); return; }
        const pj = (await pr.json()) as { pending?: ApprovalCard[] };
        const mj = (await mr.json()) as { missions?: ApprovalMission[] };
        if (!alive) return;
        setState({ cards: pj.pending ?? [], missions: mj.missions ?? [], readAt: Date.now(), source: 'ready' });
      } catch { failed(); /* the list keeps its last state */ }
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
  /** The proposals that wait on the person: with the evening adviser set up, only those it handed over. */
  rules: WaitingRule[];
  /** Proposals the adviser looks at tonight: a calm line, never a card. */
  adviserWaiting: number;
  /** A refused overview (no memory access, module off) is an answer: no rule waits. */
  source: NeedsYouSource;
  /** Accepts or refuses one proposal, says so in a toast, then reads the list again. */
  decide: (p: WaitingRule, action: 'accept' | 'reject') => Promise<void>;
};

/** The memory rule proposals still pending, kept current. */
export function useRuleProposals(): RuleProposals {
  const [all, setAll] = useState<WaitingRule[]>([]);
  const [adviser, setAdviser] = useState<AdviserRead>(null);
  const [source, setSource] = useState<NeedsYouSource>('loading');

  useEffect(() => {
    let alive = true;
    async function refreshRules() {
      try {
        const [r, a] = await Promise.all([
          fetch('/api/ui/memory/overview', { cache: 'no-store' }),
          // A failed read of the adviser's view leaves every proposal a card: nothing lies unseen.
          fetch('/api/ui/memory/adviser', { cache: 'no-store' }).catch(() => null),
        ]);
        // No memory access (or the module off): no rule row, the permissions still show.
        if (!r.ok) { if (alive) { setAll([]); setSource('ready'); } return; }
        const j = (await r.json()) as { proposals?: WaitingRule[] };
        const view = a && a.ok ? ((await a.json().catch(() => null)) as AdviserRead) : null;
        if (alive) { setAll(j.proposals ?? []); setAdviser(view); setSource('ready'); }
      } catch {
        // The list keeps its last state; only a first read that failed says so.
        if (alive) setSource((s) => (s === 'loading' ? 'failed' : s));
      }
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
    setAll((list) => list.filter((x) => x.id !== p.id));
    try {
      const r = await fetch('/api/ui/memory/overview', { cache: 'no-store' });
      if (r.ok) setAll(((await r.json()) as { proposals?: WaitingRule[] }).proposals ?? []);
    } catch { /* the next ping reads it */ }
  }, []);

  const { shown, waiting } = splitByAdviser(all, adviser);
  return { rules: shown, adviserWaiting: waiting, source, decide };
}

export type LeftoversRead = {
  notice: LeftoversNotice | null;
  /** The main agent the person hands the leftovers to. */
  generalAgent: string | null;
  /** Leftovers the evening adviser still looks at: a calm line, never a card. */
  adviserWaiting?: number;
  /** A refused read (not the owner) is an answer: no leftover line. */
  source: NeedsYouSource;
  /** Puts the line away; a failure says so in a toast and the line stays. */
  dismiss: () => Promise<void>;
};

/** The evening run's forgotten leftovers; entries deleted meanwhile drop out with the next read. */
export function useLeftoversNotice(): LeftoversRead {
  const [payload, setPayload] = useState<LeftoversPayload>({ notice: null, generalAgent: null });
  const [source, setSource] = useState<NeedsYouSource>('loading');

  useEffect(() => {
    let alive = true;
    async function refresh() {
      try {
        const r = await fetch('/api/ui/own-scratch-leftovers', { cache: 'no-store' });
        const refused = r.status === 401 || r.status === 403;
        if (!r.ok && !refused) throw new Error(String(r.status));
        const next = refused ? { notice: null, generalAgent: null } : (await r.json()) as LeftoversPayload;
        if (alive) { setPayload(next); setSource('ready'); }
      } catch {
        if (alive) setSource((s) => (s === 'loading' ? 'failed' : s));
      }
    }
    void refresh();
    const poll = setInterval(() => { void refresh(); }, POLL_MS);
    return () => { alive = false; clearInterval(poll); };
  }, []);

  const dismiss = useCallback(async () => {
    try {
      const r = await fetch('/api/ui/own-scratch-leftovers/dismiss', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      // 404: put away or cleared elsewhere already, which is what was asked.
      if (!r.ok && r.status !== 404) throw new Error(apiErrorMessage(await r.json().catch(() => ({})), { status: r.status }));
      setPayload((p) => ({ ...p, notice: null }));
    } catch (e) { toast.error((e as Error).message); }
  }, []);

  return { ...payload, source, dismiss };
}
