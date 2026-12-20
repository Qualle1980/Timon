/**
 * The chats of a project (`project_conversations`): who may file a conversation under a project.
 *
 * POST /api/general/project-link — auth: a General mission's token only, for the conversation the
 * token names. The body carries no mission id, so it can never file somebody else's chat.
 *
 * PUT /api/missions/:id/projects — auth: a signed-in person, for a conversation of their own (a
 * superadmin also for another one). Every token is refused: an agent has the route above.
 *
 * GET /api/missions/:id/projects — auth: any signed-in caller that may read the conversation.
 *
 * GET /api/project-chats?project= — auth: any signed-in caller, for the chats of its own account: a
 * person's, or those of the owner of the mission behind a token. It reads, it starts nothing.
 *
 * The rules of the links themselves live in `project-conversations.ts`.
 */
import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import { focusBoardAfterCreate } from '../../board-focus.js';
import { dbApi } from '../../db.js';
import { tokenMission } from '../../delegation-guard.js';
import { isGeneralConversation } from '../../general-conversation.js';
import { mainAgentName } from '../../main-agent.js';
import { listProjects } from '../../projects.js';
import { projectChats, setProjectConversation, validProjectSlug } from '../../project-conversations.js';
import { auditRequest } from '../../users/audit-actor.js';
import { forbidden, isMissionAuth, isPersonAuth, requireAuth, viewerFromRequest } from '../../users/identity.js';
import { scopedDb } from '../../users/scoped-db.js';

const SlugSchema = z.string().refine(validProjectSlug);
const GeneralLinkSchema = z.strictObject({ project: SlugSchema, remove: z.boolean().default(false) });
const PersonLinkSchema = z.strictObject({ project: SlugSchema, linked: z.boolean() });
const ChatsQuerySchema = z.object({ project: SlugSchema, limit: z.coerce.number().int().min(1).max(100).default(30) });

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

  app.get('/api/missions/:id/projects', (req, res) => {
    if (!requireAuth(req, res)) return;
    const mission = scopedDb(viewerFromRequest(req)).getMission(req.params.id);
    if (!mission) {
      res.status(404).json(apiError('mission_not_found', 'mission not found'));
      return;
    }
    res.json({ id: mission.id, projects: dbApi.projectsOfConversation(mission.id) });
  });

  app.put('/api/missions/:id/projects', (req, res) => {
    if (!requireAuth(req, res)) return;
    if (!isPersonAuth(req.auth)) {
      forbidden(req, res, { kind: 'scope', reason: 'only a signed-in person may file a chat under a project' });
      return;
    }
    const body = PersonLinkSchema.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json(apiError('project_link_invalid', 'expected { "project": "SLUG", "linked": boolean }'));
      return;
    }
    // Read in the viewer's scope: a chat they cannot see does not exist for them.
    const mission = scopedDb(viewerFromRequest(req)).getMission(req.params.id);
    if (!mission) {
      res.status(404).json(apiError('mission_not_found', 'mission not found'));
      return;
    }
    const userId = req.auth.user?.id;
    if (!req.auth.isSuperadmin && (!userId || mission.owner_user_id !== userId)) {
      forbidden(req, res, { kind: 'scope', reason: 'only the owner of a chat or a superadmin may file it under a project' });
      return;
    }
    const { project, linked } = body.data;
    // Only a conversation with the General belongs to a project by link: a worker's mission has
    // its project from its agent. An old link on anything else may still be taken away.
    if (linked && !isGeneralConversation(mission.id)) {
      res.status(409).json(apiError('not_a_conversation', 'only a conversation with the main agent can be filed under a project'));
      return;
    }
    const result = setProjectConversation(project, mission.id, linked);
    if (!result.ok) {
      unknownProject(res, project);
      return;
    }
    if (result.changed) auditRequest(req, linked ? 'mission.project_link' : 'mission.project_unlink', `${mission.id} ${project}`);
    res.json({ id: mission.id, project, linked, changed: result.changed, projects: result.projects });
  });

  app.get('/api/project-chats', (req, res) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const query = ChatsQuerySchema.safeParse({ project: req.query.project, limit: req.query.limit });
    if (!query.success) {
      res.status(400).json(apiError('project_chats_invalid', 'expected ?project=SLUG and an optional limit of 1 to 100'));
      return;
    }
    const { project, limit } = query.data;
    if (!listProjects().includes(project)) {
      unknownProject(res, project);
      return;
    }
    const asking = isMissionAuth(auth) && auth.missionId ? tokenMission(req) : null;
    // Whose chats: a mission reads those of its own owner, also when that owner may read everybody's.
    const ownerUserId = asking ? asking.owner_user_id : auth.user?.id;
    const agent = mainAgentName();
    const list = agent
      ? projectChats(project, { agent, viewer: viewerFromRequest(req), ownerUserId, unowned: true }, limit)
      : { chats: [], total: 0 };
    res.json({ project, total: list.total, chats: list.chats.map((chat) => ({ ...chat, this_chat: chat.mission_id === asking?.id })) });
  });
}
