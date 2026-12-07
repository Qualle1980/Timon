/**
 * A memory rule proposal waits on a person, so it raises a "Need you" card,
 * as a vault proposal does (`vault-routes.ts`). Before this, a proposal only
 * showed under the memory page's pending promotions, where nobody looks
 * unless they already know something waits (C17, live test of 06/12/2026).
 *
 * The card's anchor names the proposal; any decision closes it: the route
 * through `acceptMemoryProposal`, and the paths that settle proposals in bulk
 * (a project removed, an agent trashed) through the sweep.
 */
import { dbApi, type MemoryProposalRow } from './db.js';
import { daemonMessage } from './daemon-message.js';
import { createNotification, resolveAnchor } from './notifications.js';

const ANCHOR_PREFIX = '/memory?proposal=';

/** The anchor of a proposal's card: a page anchor, so the bell and the push open the memory page as is. */
export function memoryProposalAnchor(id: number): string {
  return `${ANCHOR_PREFIX}${id}`;
}

/** Whom the proposed rule would reach, in the English column's words. */
function audience(p: Pick<MemoryProposalRow, 'scope' | 'agent' | 'project' | 'role'>): { scope: string; name: string; text: string } {
  switch (p.scope) {
    case 'agent': return { scope: 'agent', name: p.agent ?? '?', text: `agent ${p.agent ?? '?'}` };
    case 'project': return { scope: 'project', name: p.project ?? '?', text: `project ${p.project ?? '?'}` };
    case 'role': return { scope: 'role', name: p.role ?? '?', text: `role ${p.role ?? '?'}` };
    default: return { scope: 'global', name: '', text: 'everyone' };
  }
}

/**
 * Tells the person a rule waits for them. The card rings itself: a proposal
 * outlives the mission that made it, so no mission event carries the sound.
 * The rule's text stays out of the card: it reaches the phones through the
 * push, and memory is secret-bearing; the "Waiting on you" list shows it.
 */
export function announceMemoryProposal(p: MemoryProposalRow): void {
  const who = audience(p);
  createNotification({
    type: 'action_required',
    anchor: memoryProposalAnchor(p.id),
    title: 'A memory rule waits for your approval',
    body: `New ${p.kind} for ${who.text}: accept or refuse it.`,
    message: daemonMessage('memory_proposal_pending', { kind: p.kind, scope: who.scope, name: who.name }),
    ownerUserId: p.owner_user_id ?? null,
    sound: 'approval',
  });
}

/** Closes the card of one proposal, once it is no longer waiting. */
export function closeMemoryProposalCard(id: number): void {
  resolveAnchor(memoryProposalAnchor(id));
}

/**
 * Closes the cards of every proposal that no longer waits: decided, deleted,
 * or parked with its trashed agent. For the paths that settle proposals in
 * SQL, with no proposal at hand. Returns the number of cards closed.
 */
export function closeSettledMemoryProposalCards(): number {
  let closed = 0;
  for (const row of dbApi.listActiveNotificationsByAnchorPrefix(ANCHOR_PREFIX, 'action_required')) {
    const id = Number(row.anchor?.slice(ANCHOR_PREFIX.length));
    if (!Number.isInteger(id)) continue;
    const p = dbApi.getProposal(id);
    // `trash:` as `listPendingProposals` spells it: a parked proposal waits for a restore, not a person.
    if (p && p.status === 'pending' && !p.agent?.startsWith('trash:')) continue;
    closed += resolveAnchor(memoryProposalAnchor(id));
  }
  return closed;
}
