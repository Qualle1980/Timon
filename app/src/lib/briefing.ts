/**
 * Shared shapes for the morning briefing card and the Briefings archive.
 * Mirrors the daemon's `daily-briefing.ts` / archive payload.
 */

import type { MailBadge } from './mail';

export type BriefingStructuredItem =
  | TopBriefingItem
  | { type: 'health_summary'; worst: string; measured: number; wrong: number; unknown: number; important?: boolean }
  | { type: 'health_check'; id: string; status: string; text: string; message?: unknown; action?: { text: string; message?: unknown }; important?: boolean }
  | { type: 'mission_status'; count: number; status: string; important?: boolean }
  | { type: 'mission_ended'; status: string; name: string; important?: boolean }
  | { type: 'project_activity'; slug: string; commits: string; subject: string; important?: boolean }
  | { type: 'approval'; name: string; important?: boolean }
  | { type: 'blocked_task'; title: string; reason?: string; important?: boolean }
  | { type: 'upstream_release'; repo: string; tag: string; date: string; important?: boolean }
  | { type: 'vault_note'; title: string; path: string; important?: boolean }
  | { type: 'continue_project'; slug: string; finished: number; open: number; next?: string; important?: boolean }
  | { type: 'unsaved_project'; slug: string; uncommitted: number; unpushed?: number; noRemote: boolean; unreadable?: boolean; important?: boolean }
  | { type: 'news_proposal'; repo: string; tag: string; title: string; why: string; effort: 'small' | 'medium' | 'large'; url: string; important?: boolean }
  | { type: 'job_match'; title: string; company: string; remote: 'full' | 'partial' | 'unknown'; score: number; fit: string; important?: boolean }
  | { type: 'job_none'; reason: 'none' | 'pending' | 'unscored'; important?: boolean }
  | { type: 'mail_account'; account: 'hotmail' | 'gmail' | 'contact' | 'studio'; state: string; recent: number; importantCount: number; important?: boolean }
  | { type: 'mail_important'; account: 'hotmail' | 'gmail' | 'contact' | 'studio'; from: string; subject: string; summary: string; level: number; needsReply: boolean; badge?: MailBadge; due?: string | null; important?: boolean }
  | { type: 'mail_unrated'; count: number; important?: boolean }
  | { type: 'workday_step'; id: string; state: string; detail: string; important?: boolean }
  | { type: 'workday_trashed'; name: string; path?: string; bytes?: number; reason?: string; reasonDe?: string; important?: boolean }
  /** A leftover that vanished without a record in the Recycle Bin: it may be deleted for good. */
  | { type: 'workday_lost'; name: string; path: string; important?: boolean }
  /** Leftovers that stayed because the Recycle Bin of their drive cannot be relied on. */
  | { type: 'workday_no_bin'; drives: string; count: number; important?: boolean }
  | { type: 'workday_leftovers'; found: number; trashed: number; binned: number; busy: number; notChecked: number; important?: boolean }
  | { type: 'workday_unsaved'; slug: string; uncommitted: number; unpushed?: number; noRemote: boolean; unreadable?: boolean; important?: boolean }
  | { type: 'workday_news'; repo: string; tag: string; title: string; why: string; effort: string; url: string; important?: boolean }
  | { type: 'workday_dream'; title: string; kind: string; href: string; important?: boolean }
  | { type: 'workday_backup'; detail: string; state: string; important?: boolean }
  | {
    type: 'workday_to_delete';
    name: string;
    path?: string;
    bytes?: number;
    reason?: string;
    reasonDe?: string;
    labelDe?: string;
    /** The day from which the evening puts it aside when nobody answered. */
    parksOn?: string;
    important?: boolean;
  };

/** Why a project has no safe copy, as the daemon names it. */
export type NotSecuredWhy = 'no_git' | 'unreadable' | 'paused' | 'same_drive' | 'failed' | 'too_large' | 'no_space';

export type TopBriefingItem =
  | { type: 'only_you'; advice: 'deadline' | 'mail' | 'health' | 'approve' | 'rules' | 'leftovers' | 'test' | 'error' | 'notes'; of?: BriefingStructuredItem; section?: string; title?: string; count?: number; important?: boolean }
  | { type: 'only_you_more'; count: number; important?: boolean }
  | { type: 'night_done'; what: 'task' | 'plan' | 'incident' | 'todo' | 'parked' | 'secured' | 'trashed'; label: string; project?: string; to?: string; count?: number; leftOut?: number; ignored?: number; important?: boolean }
  | { type: 'night_waiting'; what: 'paused' | 'blocked' | 'not_secured' | 'would_close'; label: string; project?: string; why?: NotSecuredWhy; because?: string; leftOut?: number; ignored?: number; important?: boolean };

/** The parts a briefing opens with; every other section folds below them. */
export const TOP_SECTION_KEYS: readonly string[] = ['only_you', 'night_done', 'night_waiting'];

export type BriefingSectionKey =
  | 'approvals' | 'blocked' | 'missions' | 'projects' | 'upstream' | 'vault'
  | 'health' | 'continue' | 'unsaved' | 'news' | 'jobs' | 'mail' | 'films' | 'workday' | 'to_delete';

export type BriefingSection = {
  key: BriefingSectionKey | string;
  ok: boolean;
  count: number;
  items: string[];
  structuredItems?: BriefingStructuredItem[];
  error?: string;
};

export type Briefing = {
  day: string;
  createdAt: number;
  since: number;
  sections: BriefingSection[];
};

export type ArchiveBriefing = {
  id: string;
  day: string;
  createdAt: number;
  seenAt: number | null;
  removedFromListAt: number | null;
  briefing: Briefing;
};

export type ArchiveListItem = {
  id: string;
  day: string;
  createdAt: number;
  summary: string;
  seen: boolean;
  removedFromList: boolean;
};

/** Sections shown on the morning card (live inbox stays out). */
export const MORNING_SECTION_KEYS: readonly string[] = [
  ...['only_you', 'night_done', 'night_waiting'],
  'health', 'continue', 'missions', 'projects', 'unsaved', 'upstream', 'news', 'jobs', 'mail', 'films', 'vault', 'workday', 'to_delete',
];

/** The figure beside a section's title. The state of Timon has none: its first line says it, and "0" would read as nothing checked. */
export function sectionCountText(section: Pick<BriefingSection, 'key' | 'ok' | 'count'>, unavailable: string): string {
  if (!section.ok) return unavailable;
  return section.key === 'health' ? '' : String(section.count);
}

export function sectionByKey(briefing: Briefing, key: string): BriefingSection | undefined {
  return briefing.sections.find((s) => s.key === key);
}

export function toDeleteItems(briefing: Briefing): Extract<BriefingStructuredItem, { type: 'workday_to_delete' }>[] {
  const section = sectionByKey(briefing, 'to_delete');
  if (!section?.structuredItems) return [];
  return section.structuredItems.filter((i): i is Extract<BriefingStructuredItem, { type: 'workday_to_delete' }> => i.type === 'workday_to_delete');
}

export function trashPathsOf(items: Extract<BriefingStructuredItem, { type: 'workday_to_delete' }>[]): string[] {
  return items.map((i) => i.path).filter((p): p is string => typeof p === 'string' && p.length > 0);
}

export function itemIsImportant(item: BriefingStructuredItem): boolean {
  return item.important === true;
}
