/** What the review surface says of a knowledge-vault proposal, and where it sends a decision. */
import { t } from '@/lib/i18n';

/** A proposal as the daemon returns it (`orchestrator/src/vault.ts`, `VaultProposal`). */
export type VaultProposal = {
  id: string;
  path: string;
  /** Hash of the note when proposed; null = the note does not exist yet. */
  baseSha: string | null;
  content: string;
  diff: string;
  rationale: string;
  proposer: string | null;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: number;
  decidedAt?: number;
  decidedBy?: string | null;
};

export type VaultDecision = 'approve' | 'reject';

/** The query parameter the "Need you" card opens the surface with (`vaultProposalAnchor`). */
export const VAULT_PROPOSAL_PARAM = 'vault-proposal';

export function vaultDecisionUrl(id: string, decision: VaultDecision): string {
  return `/api/ui/vault/proposals/${encodeURIComponent(id)}/${decision}`;
}

export function proposalOperation(p: Pick<VaultProposal, 'baseSha'>): 'create' | 'update' {
  return p.baseSha === null ? 'create' : 'update';
}

export function pendingCount(list: readonly Pick<VaultProposal, 'status'>[]): number {
  return list.filter((p) => p.status === 'pending').length;
}

export function proposerLabel(p: Pick<VaultProposal, 'proposer'>): string {
  return p.proposer ?? t('vaultProposals.unknownProposer');
}

export type DiffRow = { kind: 'added' | 'removed' | 'same'; text: string };

/** The daemon's line diff, row by row; its `---` / `+++` headers say nothing a reader needs. */
export function diffRows(diff: string): DiffRow[] {
  const lines = diff.split('\n');
  const body = lines.length >= 2 && lines[0]!.startsWith('---') && lines[1]!.startsWith('+++') ? lines.slice(2) : lines;
  return body.map((line) => {
    if (line.startsWith('+')) return { kind: 'added', text: line.slice(1) };
    if (line.startsWith('-')) return { kind: 'removed', text: line.slice(1) };
    return { kind: 'same', text: line.startsWith(' ') ? line.slice(1) : line };
  });
}

export function proposalIdFromSearch(search: string): string | null {
  return new URLSearchParams(search).get(VAULT_PROPOSAL_PARAM) || null;
}
