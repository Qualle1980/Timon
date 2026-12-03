'use client';

/**
 * The review surface of the knowledge-vault proposals: what an agent wants to
 * write, and the person's Approve / Refuse. Same cards as the memory page's
 * pending promotions. Opened over the vault graph, by its button or by the
 * "Need you" card (`/brain?vault-proposal=<id>`).
 */
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { apiErrorMessage } from '@/lib/api-error';
import { t } from '@/lib/i18n';
import { formatRelativeTime } from '@/lib/intl';
import { sseOn } from '@/lib/sse-stream';
import { cn } from '@/lib/utils';
import {
  diffRows, pendingCount, proposalKindEffect, proposalKindLabel, proposalOperation, proposalOtherNotes, proposerLabel, vaultDecisionUrl,
  type VaultDecision, type VaultProposal,
} from './vault-proposal-view';

const RECENT_SHOWN = 5;

/** Every proposal, read again on each notification ping (a creation or a decision). */
export function useVaultProposals(): { list: VaultProposal[] | null; error: string | null; refresh: () => Promise<void> } {
  const [list, setList] = useState<VaultProposal[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try {
      const r = await fetch('/api/ui/vault/proposals', { cache: 'no-store' });
      const j = await r.json().catch(() => ({})) as { proposals?: VaultProposal[] };
      if (!r.ok) throw new Error(apiErrorMessage(j, { status: r.status }));
      setList(j.proposals ?? []);
      setError(null);
    } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => {
    void refresh();
    return sseOn('notifications_changed', () => void refresh());
  }, [refresh]);
  return { list, error, refresh };
}

export function VaultProposalsButton({ count, onOpen }: { count: number; onOpen: () => void }) {
  return (
    <Button
      size="sm"
      variant="outline"
      className="h-7 gap-1.5 bg-background/90 px-2.5 text-[12px] shadow-sm"
      onClick={onOpen}
      title={t('vaultProposals.openHint', { count })}
      aria-label={t('vaultProposals.openHint', { count })}
    >
      {t('vaultProposals.open')}
      {count > 0 && <Badge className="h-4 min-w-4 justify-center px-1 text-[10px] tabular-nums">{count}</Badge>}
    </Button>
  );
}

export function VaultProposalsDialog({ open, focusId, list, error, refresh, onClose }: {
  open: boolean;
  /** The proposal a notification named: shown first. */
  focusId: string | null;
  list: VaultProposal[] | null;
  error: string | null;
  refresh: () => Promise<void>;
  onClose: () => void;
}) {
  const decide = useCallback(async (p: VaultProposal, decision: VaultDecision) => {
    try {
      const r = await fetch(vaultDecisionUrl(p.id, decision), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(apiErrorMessage(j, { status: r.status }));
      toast.success(decision === 'approve' ? t('vaultProposals.approved', { path: p.path }) : t('vaultProposals.rejected', { path: p.path }));
    } catch (e) { toast.error((e as Error).message); }
    // A refused decision may mean the card is out of date: show what is there now.
    await refresh();
  }, [refresh]);

  const pending = (list ?? []).filter((p) => p.status === 'pending')
    .sort((a, b) => Number(b.id === focusId) - Number(a.id === focusId));
  const recent = (list ?? []).filter((p) => p.status !== 'pending')
    .sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0)).slice(0, RECENT_SHOWN);

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="flex max-h-[85vh] max-w-3xl flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            {t('vaultProposals.title')}
            {pendingCount(list ?? []) > 0 && <Badge className="h-5 px-1.5 text-[10px] tabular-nums">{pendingCount(list ?? [])}</Badge>}
            <Button size="sm" variant="ghost" className="ml-auto h-6 text-[11px]" onClick={() => void refresh()} title={t('vaultProposals.refresh')} aria-label={t('vaultProposals.refresh')}>↻</Button>
          </DialogTitle>
          <DialogDescription className="text-[11.5px]">{t('vaultProposals.description')}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
          {error && <p className="py-2 text-[12px] text-destructive">{t('vaultProposals.loadFailed', { error })}</p>}
          {list === null && !error ? (
            <p className="py-6 text-center text-[12px] text-muted-foreground">{t('vaultProposals.loading')}</p>
          ) : pending.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-[12.5px] text-muted-foreground">
              {t('vaultProposals.empty')}
            </div>
          ) : (
            <ul className="flex flex-col gap-2">
              {pending.map((p) => (
                <ProposalCard key={p.id} p={p} focused={p.id === focusId} onDecide={(d) => decide(p, d)} />
              ))}
            </ul>
          )}
          {recent.length > 0 && (
            <>
              <h3 className="mt-5 text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground/80">{t('vaultProposals.recent')}</h3>
              <ul className="mt-2 flex flex-col gap-1.5">
                {recent.map((p) => (
                  <li key={p.id} className="flex items-center gap-2 rounded-lg bg-card/30 px-3 py-1.5 text-[11.5px]">
                    <Badge variant={p.status === 'approved' ? 'default' : 'secondary'} className="h-5 px-1.5 text-[10px]">
                      {p.status === 'approved' ? t('vaultProposals.statusApproved') : t('vaultProposals.statusRejected')}
                    </Badge>
                    <span className="min-w-0 truncate">{p.path}</span>
                    <span className="ml-auto shrink-0 text-[10.5px] text-muted-foreground">{p.decidedAt ? formatRelativeTime(p.decidedAt) : ''}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ProposalCard({ p, focused, onDecide }: { p: VaultProposal; focused: boolean; onDecide: (d: VaultDecision) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<'diff' | 'text'>('diff');
  const operation = proposalOperation(p);
  const kindLabel = proposalKindLabel(p);
  const kindEffect = proposalKindEffect(p);
  const otherNotes = proposalOtherNotes(p);
  const act = (d: VaultDecision) => async () => { setBusy(true); try { await onDecide(d); } finally { setBusy(false); } };
  return (
    <li className={cn('rounded-lg border bg-card/30 px-3.5 py-2.5', focused ? 'border-primary/60' : 'border-border')}>
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <Badge variant={operation === 'create' ? 'default' : 'secondary'} className="h-5 px-1.5 text-[10px]">
          {operation === 'create' ? t('vaultProposals.create') : t('vaultProposals.update')}
        </Badge>
        {kindLabel && <Badge variant="outline" className="h-5 px-1.5 text-[10px]">{kindLabel}</Badge>}
        <span className="min-w-0 break-all text-[12.5px] font-medium text-foreground">{p.path}</span>
        <span className="text-muted-foreground/70">{t('vaultProposals.proposedBy', { name: proposerLabel(p) })}</span>
        <span className="text-muted-foreground/60">{formatRelativeTime(p.createdAt)}</span>
        <span className="ml-auto flex items-center gap-1.5">
          <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" disabled={busy} onClick={act('approve')}>✓ {t('vaultProposals.approve')}</Button>
          <Button size="sm" variant="ghost" className="h-6 px-2 text-[10px] text-muted-foreground" disabled={busy} onClick={act('reject')}>✗ {t('vaultProposals.reject')}</Button>
        </span>
      </div>
      {kindEffect && (
        <div className="mt-1 text-[11.5px] text-muted-foreground">
          {otherNotes.length > 0 && <p>{t('vaultProposals.together', { notes: otherNotes.join(', ') })}</p>}
          <p>{kindEffect}</p>
        </div>
      )}
      {p.rationale && <p className="mt-1 text-[11.5px] text-muted-foreground">{p.rationale}</p>}
      <div className="mt-2 inline-flex gap-0.5 rounded-md border border-border bg-muted/30 p-0.5">
        {(['diff', 'text'] as const).map((v) => (
          <button
            key={v}
            onClick={() => setView(v)}
            className={cn('rounded px-2 py-0.5 text-[10.5px]', view === v ? 'bg-primary font-semibold text-primary-foreground' : 'text-muted-foreground hover:text-foreground')}
          >
            {v === 'diff' ? t('vaultProposals.changes') : t('vaultProposals.fullText')}
          </button>
        ))}
      </div>
      <pre
        /* code-font: a note's markdown and its line diff */ className="mt-1.5 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/30 px-3 py-2 font-mono text-[11.5px] leading-relaxed"
      >
        {view === 'text' ? p.content : diffRows(p.diff).map((row, i) => (
          <span
            key={i}
            className={cn('block', row.kind === 'added' && 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300', row.kind === 'removed' && 'bg-destructive/10 text-destructive line-through')}
          >
            {row.kind === 'added' ? '+ ' : row.kind === 'removed' ? '- ' : '  '}{row.text}
          </span>
        ))}
      </pre>
    </li>
  );
}
