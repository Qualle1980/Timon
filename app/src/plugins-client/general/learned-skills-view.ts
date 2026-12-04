/**
 * Pure helpers for the Learned skills section on the Learning card.
 * Status labels, button visibility and request bodies stay free of DOM so
 * tests cover them without rendering.
 */

export type LearnedSkillSource = {
  root_id: string;
  review_id: string;
  sha: string;
};

export type LearnedSkill = {
  id: string;
  title: string;
  task_type: string;
  project: string | null;
  family: string;
  sources: LearnedSkillSource[];
  runs: number;
  content: string;
  digest: string;
  approved: boolean;
  approved_by: string | null;
  approved_at: number | null;
  created_at: number;
  updated_at: number;
  /** Server status; `expired` once an approval is older than its time limit. */
  status?: 'draft' | 'approved' | 'expired';
  expires_at?: number | null;
};

/** draft | approved | approval voided on the text the person is editing | approval lapsed */
export type LearnedSkillStatus = 'draft' | 'approved' | 'approval_invalid' | 'expired';

export type LearnedSkillActions = {
  save: boolean;
  approve: boolean;
  revoke: boolean;
};

function isSource(value: unknown): value is LearnedSkillSource {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.root_id === 'string'
    && typeof row.review_id === 'string'
    && typeof row.sha === 'string';
}

export function isLearnedSkill(value: unknown): value is LearnedSkill {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'string'
    && typeof row.title === 'string'
    && typeof row.task_type === 'string'
    && (row.project === null || typeof row.project === 'string')
    && typeof row.family === 'string'
    && Array.isArray(row.sources) && row.sources.every(isSource)
    && typeof row.runs === 'number'
    && typeof row.content === 'string'
    && typeof row.digest === 'string'
    && typeof row.approved === 'boolean'
    && (row.approved_by === null || typeof row.approved_by === 'string')
    && (row.approved_at === null || typeof row.approved_at === 'number')
    && typeof row.created_at === 'number'
    && typeof row.updated_at === 'number';
}

export function parseLearnedSkills(body: unknown): LearnedSkill[] | null {
  if (!body || typeof body !== 'object') return null;
  const skills = (body as { skills?: unknown }).skills;
  if (!Array.isArray(skills) || !skills.every(isLearnedSkill)) return null;
  return skills;
}

/**
 * Status of one skill as shown. When the editable text differs from the saved
 * text of an approved skill, the approval no longer covers what is on screen.
 */
export function learnedSkillStatus(
  skill: Pick<LearnedSkill, 'approved' | 'status'>,
  draftContent?: string,
  savedContent?: string,
): LearnedSkillStatus {
  const dirty = draftContent !== undefined
    && savedContent !== undefined
    && draftContent !== savedContent;
  if (skill.approved && dirty) return 'approval_invalid';
  if (skill.approved) return 'approved';
  // A lapsed approval is no draft: the person approved it once and only needs to confirm it again.
  if (skill.status === 'expired') return 'expired';
  return 'draft';
}

/** i18n key for a status label (under cockpit.lessons). */
export function learnedSkillStatusKey(status: LearnedSkillStatus): string {
  switch (status) {
    case 'draft': return 'cockpit.lessons.skillStatusDraft';
    case 'approved': return 'cockpit.lessons.skillStatusApproved';
    case 'approval_invalid': return 'cockpit.lessons.skillStatusInvalid';
    case 'expired': return 'cockpit.lessons.skillStatusExpired';
  }
}

/** Which action buttons to show. Revoke only while the skill is approved. */
export function learnedSkillActions(skill: Pick<LearnedSkill, 'approved'>): LearnedSkillActions {
  return {
    save: true,
    approve: true,
    revoke: skill.approved,
  };
}

/** Body for PUT: the text the person edited. */
export function saveLearnedSkillBody(content: string): { content: string } {
  return { content };
}

/**
 * Body for POST approve: the digest the server gave for the text that was
 * read. Never compute a digest on the client.
 */
export function approveLearnedSkillBody(skill: Pick<LearnedSkill, 'digest'>): { digest: string } {
  return { digest: skill.digest };
}

/** Short ids of the runs a draft came from, for the sources line. */
export function learnedSkillSourceLabels(sources: LearnedSkillSource[]): string[] {
  return sources.map((source) => source.root_id.slice(0, 8));
}
