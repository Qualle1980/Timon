/**
 * Which conversation a studio or song notice goes to.
 *
 * A notice without a target opens a new conversation for every message ("New message for Jarvis"), and a fresh
 * General that has never seen the studio chat then answers it. So the notice names a conversation, in this order:
 *
 * 1. the conversation that ordered the job (saved with the job, taken from the request's own authentication);
 * 2. when there is none, or it is gone: the newest General conversation linked to the studio project;
 * 3. else the person's current main conversation, else their newest General conversation;
 * 4. only when none of these exists: no target (the wake then opens a conversation, as it always did).
 *
 * `wake.ts` delivers into a target only when the agent AND the owner of message and conversation are the same, so the
 * owner that goes out with the notice is the owner of the target conversation, never a guess.
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { dbApi } from '../../db.js';
import { isGeneralConversation } from '../../general-conversation.js';
import { compareKey } from '../../path-delete-rules.js';
import { listProjects, readMeta } from '../../projects.js';

/** The setting that names the studio folder. */
export const STUDIO_DIR_SETTING = 'STUDIO_DIR';

/** Slug of the studio project when its folder cannot be matched (the name the project has always had). */
const STUDIO_PROJECT_FALLBACK = 'studio';

export type NoticeTarget = { missionId: string; ownerUserId: string | null };

/** Looks through links and case, so that `D:\Projects\Studio` and `d:\projects\studio\` are one folder. */
function folderKey(path: string): string {
  let real = resolve(path);
  try { real = realpathSync.native(real); } catch { /* a folder that is gone is compared as written */ }
  return compareKey(real, process.platform);
}

/** Projects whose working folder is the studio folder; the project called "studio" only when no folder matches. */
export function studioProjectSlugs(studioDir: string): string[] {
  const wanted = studioDir.trim() ? folderKey(studioDir) : '';
  const known = listProjects();
  const byFolder = wanted
    ? known.filter((slug) => {
      try { const cwd = readMeta(slug).cwd; return !!cwd && folderKey(cwd) === wanted; } catch { return false; }
    })
    : [];
  if (byFolder.length) return byFolder;
  return known.includes(STUDIO_PROJECT_FALLBACK) ? [STUDIO_PROJECT_FALLBACK] : [];
}

/** The conversation `id` when it is still a General conversation of `general` (and of `owner`, when one is asked for). */
function usable(general: string, id: string | null | undefined, owner?: string | null): NoticeTarget | null {
  if (!id) return null;
  const m = dbApi.getMission(id);
  if (!m || m.agent_name.toLowerCase() !== general.toLowerCase()) return null;
  if (owner !== undefined && m.owner_user_id !== owner) return null;
  if (!isGeneralConversation(id)) return null;
  return { missionId: m.id, ownerUserId: m.owner_user_id };
}

const activityOf = (id: string): number => {
  const m = dbApi.getMission(id);
  return m ? Math.max(m.started_at, m.ended_at ?? 0) : 0;
};

/**
 * @param chat the conversation that ordered the job, when it is known
 * @param owner the account the notice belongs to when nothing names a conversation (the General's seat)
 */
export function studioNoticeTarget(general: string, chat: string | null | undefined, owner: string | null, studioDir: string): NoticeTarget | null {
  const ordered = usable(general, chat);
  if (ordered) return ordered;
  const linked = [...new Set(studioProjectSlugs(studioDir).flatMap((slug) => dbApi.listProjectConversationIds(slug)))]
    .filter((id) => usable(general, id, owner))
    .sort((a, b) => activityOf(b) - activityOf(a));
  const inProject = usable(general, linked[0], owner);
  if (inProject) return inProject;
  const current = usable(general, dbApi.currentMainConversation(owner), owner);
  if (current) return current;
  for (const row of dbApi.listMissions(50, [general])) {
    const found = usable(general, row.id, owner);
    if (found) return found;
  }
  return null;
}
