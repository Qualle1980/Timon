/**
 * Shared shapes for the morning briefing card and the Briefings archive.
 * Mirrors the daemon's `daily-briefing.ts` / archive payload.
 */

export type BriefingStructuredItem =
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
  | { type: 'workday_step'; id: string; state: string; detail: string; important?: boolean }
  | { type: 'workday_trashed'; name: string; path?: string; bytes?: number; reason?: string; reasonDe?: string; important?: boolean }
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
    important?: boolean;
  };

export type BriefingSectionKey =
  | 'approvals' | 'blocked' | 'missions' | 'projects' | 'upstream' | 'vault'
  | 'continue' | 'unsaved' | 'news' | 'jobs' | 'workday' | 'to_delete';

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
  'continue', 'missions', 'projects', 'unsaved', 'upstream', 'news', 'jobs', 'vault', 'workday', 'to_delete',
];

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
