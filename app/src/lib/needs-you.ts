/**
 * The "Needs you" inbox, as a pure function: everything that waits on the
 * person, in one list and one count.
 *
 * Before it, what waited was spread over the "Waiting on you" card, the
 * "Blocked" card and the morning briefing, and they contradicted each other
 * (the briefing's snapshot said 3 while the live cards said none). The inbox
 * reads the same live sources as the two cards and orders them by urgency:
 * the permission cards first (a mission is stopped on them), then the memory
 * rule proposals, then the blocked tasks, then the evening leftover notice;
 * inside each group the oldest first.
 *
 * Nothing is claimed before it is known: while a source has not answered yet
 * and nothing else waits, the state is `loading`, never `empty`; a source that
 * failed and left the list empty makes it `unreadable`.
 */
import type { BlockerRow } from './blockers';
import type { LeftoversNotice } from './own-scratch-leftovers';
import type { PendingApprovalRow } from './pending-approvals';

/** Where one source stands: not answered yet, answered, or its last read failed before any answer. */
export type NeedsYouSource = 'loading' | 'ready' | 'failed';

/** A rule proposal row, the fields the inbox orders by. */
export type NeedsYouRule = { id: number; since: number };

export type NeedsYouItem<R extends NeedsYouRule> =
  | { kind: 'permission'; key: string; since: number; row: PendingApprovalRow }
  | { kind: 'rule'; key: string; since: number; row: R }
  | { kind: 'blocked'; key: string; since: number; row: BlockerRow }
  | { kind: 'leftovers'; key: string; since: number; row: LeftoversNotice };

export type NeedsYouView<R extends NeedsYouRule> = {
  /** `items` as soon as one thing waits, whatever the other sources say. */
  status: 'loading' | 'unreadable' | 'empty' | 'items';
  items: NeedsYouItem<R>[];
  /** The header's count: every item of every group. */
  total: number;
  counts: { permissions: number; rules: number; blocked: number; leftovers: number };
};

export type NeedsYouInput<R extends NeedsYouRule> = {
  permissions: readonly PendingApprovalRow[];
  rules: readonly R[];
  blocked: readonly BlockerRow[];
  /** Evening leftover notice still present after a restart; null when none. */
  leftovers?: LeftoversNotice | null;
  /** The state of each source read; their order does not matter. */
  sources: readonly NeedsYouSource[];
};

/** Placement id of the combined inbox on the widget host. */
export const NEEDS_YOU_WIDGET_ID = 'plugin:@timon/missions:needs-you';

/** Placement id of the permission-card tile ("Waiting on you"). */
export const WAITING_ON_YOU_WIDGET_ID = 'plugin:@timon/missions:pending-approvals';

/**
 * When both tiles sit on the layout, the permission and rule rows must appear
 * only once. The combined inbox keeps them; the Waiting on you tile stays
 * mounted but lists none of those rows.
 */
export function waitingCoveredByNeedsYou(placedIds: ReadonlySet<string>): boolean {
  return placedIds.has(NEEDS_YOU_WIDGET_ID) && placedIds.has(WAITING_ON_YOU_WIDGET_ID);
}

const oldestFirst = <T extends { since: number; key: string }>(a: T, b: T) => a.since - b.since || a.key.localeCompare(b.key);

export function needsYouView<R extends NeedsYouRule>(input: NeedsYouInput<R>): NeedsYouView<R> {
  const permissions = input.permissions
    .map((row) => ({ kind: 'permission' as const, key: `permission:${row.missionId}`, since: row.since, row }))
    .sort(oldestFirst);
  const rules = input.rules
    .map((row) => ({ kind: 'rule' as const, key: `rule:${row.id}`, since: row.since, row }))
    .sort(oldestFirst);
  const blocked = input.blocked
    .map((row) => ({ kind: 'blocked' as const, key: `blocked:${row.taskId}`, since: row.since, row }))
    .sort(oldestFirst);
  const leftoversNotice = input.leftovers && input.leftovers.count > 0 ? input.leftovers : null;
  const leftovers = leftoversNotice
    ? [{
        kind: 'leftovers' as const,
        key: 'leftovers:current',
        since: Date.parse(leftoversNotice.listedAt) || 0,
        row: leftoversNotice,
      }]
    : [];
  const items: NeedsYouItem<R>[] = [...permissions, ...rules, ...blocked, ...leftovers];
  const total = items.length;
  const status = total > 0
    ? 'items'
    : input.sources.includes('failed')
      ? 'unreadable'
      : input.sources.includes('loading') ? 'loading' : 'empty';
  return {
    status,
    items,
    total,
    counts: {
      permissions: permissions.length,
      rules: rules.length,
      blocked: blocked.length,
      leftovers: leftovers.length,
    },
  };
}
