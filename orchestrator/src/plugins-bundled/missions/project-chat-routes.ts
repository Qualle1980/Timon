/**
 * The chats of a project (`project_conversations`): who may file a conversation under a project.
 *
 * POST /api/general/project-link — auth: a General mission's token only, for the conversation the
 * token names. The body carries no mission id, so it can never file somebody else's chat.
 *
 * The rules of the links themselves live in `project-conversations.ts`.
 */
import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import { focusBoardAfterCreate } from '../../board-focus.js';
import { tokenMission } from '../../delegation-guard.js';
import { isGeneralConversation } from '../../general-conversation.js';
import { setProjectConversation, validProjectSlug } from '../../project-conversations.js';
import { auditRequest } from '../../users/audit-actor.js';
import { isMissionAuth, requireAuth } from '../../users/identity.js';

const SlugSchema = z.string().refine(validProjectSlug);
const GeneralLinkSchema = z.strictObject({ project: SlugSchema, remove: z.boolean().default(false) });

/** The General's own conversation behind the request, or null after a 401/403. */
function generalConversationOf(req: Request, res: Response): ReturnType<typeof tokenMission> {
  const auth = requireAuth(req, res);
  if (!auth) return null;
  const mission = isMissionAuth(auth) && auth.missionId ? tokenMission(req) : null;
  // `isGeneralConversation`, not the agent's name: a task or sub-mission of the main agent is no chat.
  if (!mission || !isGeneralConversation(mission.id)) {
    res.status(403).json(apiError('general_only', 'only the General files its own conversation under a project'));
    return null;
  }
  return mission;
}

function unknownProject(res: Response, project: string): void {
  res.status(404).json(apiError('project_unknown', `no project "${project}": nothing was linked or created; project_list has the slugs`, { project }));
}

export function registerProjectChatRoutes(app: Router): void {
  app.post('/api/general/project-link', (req, res) => {
    const mission = generalConversationOf(req, res);
    if (!mission) return;
    const body = GeneralLinkSchema.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json(apiError('project_link_invalid', 'expected { "project": "SLUG", "remove"?: boolean }'));
      return;
    }
    const { project, remove } = body.data;
    const result = setProjectConversation(project, mission.id, !remove);
    if (!result.ok) {
      unknownProject(res, project);
      return;
    }
    if (result.changed) auditRequest(req, remove ? 'mission.project_unlink' : 'mission.project_link', `${mission.id} ${project}`);
    // The board follows, as it does for a project the General creates: the person sees the chat there.
    if (!remove) focusBoardAfterCreate(req, project);
    res.json({ project, linked: !remove, changed: result.changed, projects: result.projects });
  });
}
