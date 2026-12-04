/** What the review surface says of a knowledge-vault proposal, and where it sends a decision. */
import { t } from '@/lib/i18n';

/** Why a classified proposal exists. Absent on an ordinary write and on older proposals. */
export type VaultProposalKind = 'DUPLICATE' | 'MERGE' | 'SUPERSEDE' | 'CONFLICT' | 'REVIEW';

/** A note the proposal was built from, hashed when it was stored. */
export type VaultProposalSource = { path: string; sha256: string };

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
  /** Set only for a classified proposal. Omitted on an ordinary write. */
  kind?: VaultProposalKind;
  /** Notes the proposal rests on. Omitted when the proposal has none. */
  sources?: VaultProposalSource[];
  /** The two vault paths, sorted, separated by a newline. */
  pairKey?: string;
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

/** The kind as the reader sees it, or null when the proposal has none. */
export function proposalKindLabel(p: Pick<VaultProposal, 'kind'>): string | null {
  switch (p.kind) {
    case 'DUPLICATE': return t('vaultProposals.kindDuplicate');
    case 'MERGE': return t('vaultProposals.kindMerge');
    case 'SUPERSEDE': return t('vaultProposals.kindSupersede');
    case 'CONFLICT': return t('vaultProposals.kindConflict');
    case 'REVIEW': return t('vaultProposals.kindReview');
    default: return null;
  }
}

/**
 * The other notes of the pair: every source path except this proposal's own,
 * in code-point order. Equal paths keep the order they arrived in.
 */
export function proposalOtherNotes(p: Pick<VaultProposal, 'path' | 'sources'>): string[] {
  return (p.sources ?? [])
    .map((source) => source.path)
    .filter((path) => path !== p.path)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** What Approve does for this kind, or null when the proposal has none. */
export function proposalKindEffect(p: Pick<VaultProposal, 'kind'>): string | null {
  switch (p.kind) {
    case 'DUPLICATE': return t('vaultProposals.effectDuplicate');
    case 'MERGE': return t('vaultProposals.effectMerge');
    case 'SUPERSEDE': return t('vaultProposals.effectSupersede');
    case 'CONFLICT': return t('vaultProposals.effectConflict');
    case 'REVIEW': return t('vaultProposals.effectReview');
    default: return null;
  }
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
