/** What the memory page says of a proposal: whom it reaches and what accepting it does. */
import { t } from '@/lib/i18n';

type Target = { scope?: string; project?: string | null; agent?: string | null; role?: string | null };

export type MemoryProposal = {
  id: number;
  text: string;
  rationale: string | null;
  scope: string;
  slug: string | null;
  agent: string | null;
  role: string | null;
  tier: string | null;
  action: 'new' | 'merge' | 'supersede' | 'update';
  /** The rule as it is now; null when the proposal changes none. */
  targetText: string | null;
  /** Whom that rule reaches today. */
  target: (Target & { tier: string }) | null;
  change: (Target & { tier?: string; status?: string; intoText?: string | null }) | null;
  /** The rule changed since the proposal: it can only be rejected. */
  stale: boolean;
  /** Why the adviser left this rule to the person; absent from an older daemon, null when it gave no reason. */
  adviserReason?: string | null;
  adviserReasonDe?: string | null;
};

/** The adviser's reason for asking: its German wording when it wrote one, as the cards show the German text. */
export function adviserReasonOf(p: Pick<MemoryProposal, 'adviserReason' | 'adviserReasonDe'>): string | null {
  return p.adviserReasonDe || p.adviserReason || null;
}

/** By id: a global, role or agent proposal has no project to address it by. */
export function decisionUrl(p: Pick<MemoryProposal, 'id'>): string {
  return `/api/ui/memory/proposals/${p.id}`;
}

export function proposalAudience(p: Target & { slug?: string | null }): string {
  switch (p.scope) {
    case 'project': return t('memoryPage.audienceProject', { name: p.project ?? p.slug ?? '?' });
    case 'role': return t('memoryPage.audienceRole', { name: p.role ?? '?' });
    case 'agent': return t('memoryPage.audienceAgent', { name: p.agent ?? '?' });
    case 'global': return t('memoryPage.audienceGlobal');
    default: return p.scope ?? '?';
  }
}

/** The rule a proposal changes, as it is today; null when it changes none. */
export function targetLine(p: Pick<MemoryProposal, 'target' | 'targetText'>): string | null {
  if (!p.target || p.targetText === null) return null;
  return t('memoryPage.targetToday', { audience: proposalAudience(p.target) + (p.target.tier === 'core' ? ` · ${t('memoryPage.core')}` : ''), text: p.targetText });
}

export function proposalChange(p: Pick<MemoryProposal, 'action' | 'change' | 'text' | 'targetText'>): string {
  if (p.action === 'merge') return t(p.text === p.targetText ? 'memoryPage.changeSupport' : 'memoryPage.changeMerge');
  if (p.action === 'supersede') return t('memoryPage.changeSupersede');
  if (p.action !== 'update') return t('memoryPage.changeNew');
  const c = p.change ?? {};
  if (c.status === 'archived') return t(c.intoText !== undefined ? 'memoryPage.changeAbsorb' : 'memoryPage.changeArchive');
  return [
    c.scope ? t('memoryPage.changeAudience', { audience: proposalAudience(c) }) : '',
    c.tier ? t('memoryPage.changeTier', { tier: c.tier }) : '',
  ].filter(Boolean).join(' · ');
}

/** What a person is told once the card is accepted: a change of a rule is no promotion. */
export function acceptedLine(p: MemoryProposal): string {
  return p.action === 'new' ? t('memoryPage.promoted', { target: proposalAudience(p) }) : proposalChange(p);
}
