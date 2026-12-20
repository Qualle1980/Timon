/**
 * Where a message stands on the page, worked out at the moment somebody looks. The order is the rule: what the person
 * ticked off, then a security warning (which wins over every other group, the bulk header and the model), then the
 * groups a sender's address decides, then the kind the model named.
 */
import { dueState } from './due.js';
import { isSecurityWarning } from './security.js';
import { isDot, isGithub } from './senders.js';
import type { MailRow } from './store.js';

/** What the model may call a message. The first five concern the person and are important. */
export const CATEGORIES = [
  'person', 'appointment', 'money', 'authority', 'application',
  'security', 'sign_in', 'job_offer', 'housing_offer', 'newsletter', 'other',
] as const;
export type Category = (typeof CATEGORIES)[number];

export const REST_GROUPS = ['ordinary', 'github', 'jobs', 'housing', 'dot', 'signin', 'newsletter', 'past', 'unrated', 'done'] as const;
export type RestGroup = (typeof REST_GROUPS)[number];
export type MailGroup = 'important' | RestGroup;
export type Badge = 'security' | 'today' | 'overdue' | 'important';

export type Place = {
  group: MailGroup;
  /** Only for important lines. */
  badge: Badge | null;
  /** 3 = today, 2 = important, 1 = can wait, 0 = advertising, null = not rated. */
  level: number | null;
};

/** From this level on the first version of the sorting called a message important. */
const IMPORTANT_LEVEL = 2;
const GROUP_OF: Readonly<Partial<Record<Category, RestGroup>>> = {
  sign_in: 'signin', job_offer: 'jobs', housing_offer: 'housing', newsletter: 'newsletter', other: 'ordinary',
};

const important = (badge: Badge): Place => ({ group: 'important', badge, level: badge === 'today' ? 3 : 2 });
const rest = (group: RestGroup): Place => ({ group, badge: null, level: group === 'unrated' ? null : group === 'newsletter' ? 0 : 1 });

export function placeOf(row: MailRow, now: number): Place {
  if (row.done_at !== null) return rest('done');
  if (row.category === 'security' || isSecurityWarning(row)) return important('security');
  if (isDot(row.sender)) return rest('dot');
  if (isGithub(row.sender)) return rest('github');
  if (row.category === null) return unsorted(row);
  const group = GROUP_OF[row.category];
  if (group) return rest(group);
  const when = row.due ? dueState(row.due, now) : null;
  if (when === 'today') return important('today');
  if (when === 'past') return row.due_kind === 'appointment' ? rest('past') : important('overdue');
  return important('important');
}

/** Not looked at yet, or rated before there were kinds: the old place, and never "today", because no date is known. */
function unsorted(row: MailRow): Place {
  if ((row.level ?? 0) >= IMPORTANT_LEVEL) return important('important');
  if (row.bulk === 1) return rest('newsletter');
  return rest(row.level === null ? 'unrated' : 'ordinary');
}
