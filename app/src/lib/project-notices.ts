/**
 * What the dot on a project says (`/api/ui/project-notices`): `new`, something arrived in its chat
 * that the person has not looked at; `waiting`, a card there needs their answer. Looking clears the
 * first, only answering clears the second.
 */
export type ProjectNotice = { readonly new: boolean; readonly waiting: boolean };
export type ProjectNotices = ReadonlyMap<string, ProjectNotice>;

/** The daemon says on the global stream that a dot changed; the list is read again then. */
export const PROJECT_NOTICES_SSE_EVENT = 'project_notices';

/** Only projects with a dot; anything malformed is left out. */
export function parseProjectNotices(body: unknown): ProjectNotices {
  const out = new Map<string, ProjectNotice>();
  const list = body && typeof body === 'object' ? (body as { projects?: unknown }).projects : null;
  if (!Array.isArray(list)) return out;
  for (const row of list as unknown[]) {
    if (!row || typeof row !== 'object') continue;
    const { project, new: fresh, waiting } = row as { project?: unknown; new?: unknown; waiting?: unknown };
    if (typeof project !== 'string' || !project) continue;
    const notice = { new: fresh === true, waiting: waiting === true };
    if (notice.new || notice.waiting) out.set(project, notice);
  }
  return out;
}

/** The one dot for several projects, leaving out those named in `except`; null when none has one. */
export function mergedNotice(notices: ProjectNotices, except: readonly (string | null)[] = []): ProjectNotice | null {
  let fresh = false;
  let waiting = false;
  for (const [project, notice] of notices) {
    if (except.includes(project)) continue;
    fresh ||= notice.new;
    waiting ||= notice.waiting;
  }
  return fresh || waiting ? { new: fresh, waiting } : null;
}

/** The words of a dot, for a screen reader and the tooltip. */
export function noticeLabelKey(notice: ProjectNotice): 'missionRail.noticeNew' | 'missionRail.noticeWaiting' | 'missionRail.noticeNewWaiting' {
  if (notice.new && notice.waiting) return 'missionRail.noticeNewWaiting';
  return notice.waiting ? 'missionRail.noticeWaiting' : 'missionRail.noticeNew';
}
