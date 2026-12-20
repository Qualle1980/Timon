/**
 * The dot on a project: `new` while something arrived in its chat that the owner has not looked at,
 * `waiting` while a card there (or of one of its workers) needs their answer. `waiting` is read from
 * the open cards, so looking at the project does not clear it, answering does.
 *
 * Display only: no delivery, launch or decision ever reads it.
 */
import { missionsWaitingInBrowser } from './browser-handoffs.js';
import { bus, type BusEvent } from './bus.js';
import { dbApi } from './db.js';
import { isGeneralConversation } from './general-conversation.js';
import { missionsWaitingForPerson } from './permissions.js';
import { projectOfTaskRow } from './project-home.js';

export type ProjectNotice = { project: string; new: boolean; waiting: boolean };

function changed(ownerUserId: string | null, project: string): void {
  if (ownerUserId) bus.publish({ kind: 'project_notices', ownerUserId, project });
}

/**
 * Something arrived in the chat `missionId`: a return was delivered, or its turn ended. `project`
 * is what it was about, when known; else the chat's newest link. A chat of no project has no dot.
 * Never throws: what it follows already happened.
 */
export function noteDelivered(missionId: string, project: string | null): void {
  try {
    const linked = dbApi.projectsOfConversation(missionId);
    const slug = project && linked.includes(project) ? project : linked[0];
    const mission = dbApi.getMission(missionId);
    if (!slug || !mission) return;
    if (dbApi.noteProjectNotice(slug, mission.owner_user_id)) changed(mission.owner_user_id, slug);
  } catch (err) {
    console.warn(`[project-notices] ${missionId.slice(0, 8)} not noted: ${(err as Error).message}`);
  }
}

/** The projects a mission shows on: its task's, else those its chat is linked to. */
function projectsOfMission(missionId: string): string[] {
  const task = dbApi.getTaskByMission(missionId);
  const project = task ? projectOfTaskRow(task) : null;
  return project ? [project] : dbApi.projectsOfConversation(missionId);
}

/** The projects of this owner with something new or something waiting for them. */
export function projectNotices(ownerUserId: string): ProjectNotice[] {
  const out = new Map<string, ProjectNotice>();
  const entry = (project: string): ProjectNotice => {
    const found = out.get(project) ?? { project, new: false, waiting: false };
    out.set(project, found);
    return found;
  };
  for (const project of dbApi.listUnseenProjects(ownerUserId)) entry(project).new = true;
  for (const id of [...missionsWaitingForPerson(), ...missionsWaitingInBrowser(ownerUserId)]) {
    if (dbApi.getMission(id)?.owner_user_id !== ownerUserId) continue;
    for (const project of projectsOfMission(id)) entry(project).waiting = true;
  }
  return [...out.values()].sort((a, b) => a.project.localeCompare(b.project));
}

/** The owner looked at these projects; their other windows hear of it. */
export function markProjectsSeen(projects: readonly string[], ownerUserId: string): void {
  for (const project of projects) if (dbApi.markProjectSeen(project, ownerUserId)) changed(ownerUserId, project);
}

/** Follows the ends of turns and the cards; returns the stop function. */
export function watchProjectNotices(): () => void {
  const listen = (ev: BusEvent): void => {
    try {
      if (ev.kind === 'turn_complete') {
        if (ev.outcome !== 'cancelled' && isGeneralConversation(ev.missionId)) noteDelivered(ev.missionId, null);
      } else if (ev.kind === 'event' && (ev.type.startsWith('permission_') || ev.type.startsWith('browser_handoff'))) {
        const owner = dbApi.getMission(ev.missionId)?.owner_user_id ?? null;
        for (const project of projectsOfMission(ev.missionId)) changed(owner, project);
      }
    } catch (err) {
      console.warn(`[project-notices] event not followed: ${(err as Error).message}`);
    }
  };
  bus.on('event', listen);
  return () => { bus.off('event', listen); };
}
