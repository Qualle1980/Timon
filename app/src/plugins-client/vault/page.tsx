'use client';

import { useEffect, useState } from 'react';
import nextDynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { t } from '@/lib/i18n';
import { pendingCount, VAULT_PROPOSAL_PARAM } from './vault-proposal-view';
import { useVaultProposals, VaultProposalsButton, VaultProposalsDialog } from './vault-proposals-panel';

const BrainDisc = nextDynamic(() => import('./brain-disc'), {
  ssr: false,
  loading: () => (
    <div className="flex min-h-0 flex-1 items-center justify-center text-xs text-muted-foreground">
      {t('vault.loadingDisc')}
    </div>
  ),
});

export function BrainPage(): React.ReactElement {
  // `?vault-proposal=<id>`: arriving from the "Need you" card of a proposal.
  const focusId = useSearchParams().get(VAULT_PROPOSAL_PARAM);
  const [open, setOpen] = useState(focusId !== null);
  useEffect(() => { if (focusId) setOpen(true); }, [focusId]);
  const proposals = useVaultProposals();
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* A row of its own, not over the disc: the disc's corners all hold its own controls. */}
      <div className="flex shrink-0 items-center justify-end bg-background px-3 py-1.5">
        <VaultProposalsButton count={pendingCount(proposals.list ?? [])} onOpen={() => setOpen(true)} />
      </div>
      <BrainDisc />
      <VaultProposalsDialog open={open} focusId={focusId} {...proposals} onClose={() => setOpen(false)} />
    </div>
  );
}
