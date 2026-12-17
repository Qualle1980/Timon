'use client';

/**
 * What the evening adviser did in the memory (`orchestrator/src/evening-adviser.ts`): the rules it
 * adopted, each with its reason and a one-click "Take back", and which waiting proposals it handed to
 * the person. The proposals themselves stay listed on the page whatever the adviser did.
 */
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { apiErrorMessage } from '@/lib/api-error';
import { t } from '@/lib/i18n';
import { formatDateTime } from '@/lib/intl';
import { proposalAudience } from './proposal-view';

export type AdoptedRule = {
  ruleId: number;
  at: number;
  model: string | null;
  reason: string;
  text: string;
  scope: string;
  project: string | null;
  agent: string | null;
  role: string | null;
  tier: string | null;
  /** False once the rule is gone (taken back). */
  active: boolean;
};

export type AdviserMemoryRead = {
  configured: boolean;
  proposals: Record<string, 'ask' | 'waiting'>;
  adopted: AdoptedRule[];
} | null;

/** The adviser's view of the memory, read again with `reload`. A refused or failed read is null: nothing is shown of it. */
export function useAdviserMemory(): { read: AdviserMemoryRead; reload: () => Promise<void> } {
  const [read, setRead] = useState<AdviserMemoryRead>(null);
  const reload = useCallback(async () => {
    try {
      const r = await fetch('/api/ui/memory/adviser', { cache: 'no-store' });
      setRead(r.ok ? ((await r.json()) as AdviserMemoryRead) : null);
    } catch {
      setRead(null);
    }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  return { read, reload };
}

/** The badge on a proposal the adviser handed over. */
export function AdviserAsksBadge() {
  return <Badge variant="outline" className="h-5 px-1.5 text-[10px]">{t('memoryPage.adviserAsks')}</Badge>;
}

function AdoptedRow({ rule, onTakeBack }: { rule: AdoptedRule; onTakeBack: () => void }) {
  const [busy, setBusy] = useState(false);
  const takeBack = async () => {
    setBusy(true);
    try { await onTakeBack(); } finally { setBusy(false); }
  };
  return (
    <li className="rounded-lg border border-border bg-card/30 px-3.5 py-2.5" data-testid="adviser-adopted-row">
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <span className="text-muted-foreground/70">{rule.scope ? proposalAudience({ scope: rule.scope, project: rule.project, agent: rule.agent, role: rule.role }) : ''}</span>
        {rule.tier === 'core' && <Badge variant="outline" className="h-5 px-1.5 text-[10px]">{t('memoryPage.core')}</Badge>}
        <span className="tabular-nums text-muted-foreground/70">{formatDateTime(rule.at, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
        <span className="ml-auto">
          {rule.active ? (
            <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" disabled={busy} onClick={() => { void takeBack(); }} data-testid="adviser-take-back">
              {t('memoryPage.adviserTakeBack')}
            </Button>
          ) : (
            <span className="text-[10.5px] text-muted-foreground">{t('memoryPage.adviserGone')}</span>
          )}
        </span>
      </div>
      {rule.active && rule.text ? <p className="mt-1.5 whitespace-pre-wrap break-words text-[13px] leading-snug text-foreground/90">{rule.text}</p> : null}
      {rule.reason ? <p className="mt-0.5 text-[11px] italic text-muted-foreground">{rule.reason}</p> : null}
    </li>
  );
}

/** Rules the adviser took over, newest first; nothing at all when it took none. */
export function AdviserAdopted({ read, reload }: { read: AdviserMemoryRead; reload: () => Promise<void> }) {
  const adopted = read?.adopted ?? [];
  if (adopted.length === 0) return null;
  const takeBack = async (rule: AdoptedRule) => {
    try {
      const r = await fetch(`/api/ui/memory/rules/${rule.ruleId}`, { method: 'DELETE' });
      if (!r.ok && r.status !== 404) throw new Error(apiErrorMessage(await r.json().catch(() => ({})), { status: r.status }));
      toast.success(t('memoryPage.adviserTakenBack'));
    } catch (e) { toast.error((e as Error).message); }
    await reload();
  };
  return (
    <>
      <div className="mt-8 flex items-center gap-2">
        <h2 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground/80">{t('memoryPage.adviserTitle')}</h2>
      </div>
      <p className="mt-1 text-[11.5px] text-muted-foreground">{t('memoryPage.adviserHint')}</p>
      <ul className="mt-3 flex flex-col gap-2">
        {adopted.slice(0, 20).map((rule) => <AdoptedRow key={rule.ruleId} rule={rule} onTakeBack={() => takeBack(rule)} />)}
      </ul>
    </>
  );
}
