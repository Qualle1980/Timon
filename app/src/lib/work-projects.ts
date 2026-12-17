/**
 * Projects of a project-less agent's running and recent work.
 *
 * The General (and any other agent with no project of its own) still
 * launches worker missions and tasks that live in projects. The Git stack
 * beside that agent's chat shows those projects: one directly, several
 * behind a picker, none with today's empty note.
 *
 * Sources already on the wire — no new daemon shape:
 * - projects linked to this conversation (`conversation_projects`)
 * - child missions of this agent's missions (`parent_mission_id`)
 * - open-conversation delegations
 * - the active-agents feed for those children
 * - pending tasks of those worker agents
 */

/** Most projects a project-less agent's Git stack will offer. */
export const WORK_PROJECTS_CAP = 10;

export type WorkProjectHit = { slug: string; at: number };

export type WorkProjectMission = {
  id: string;
  agent_name: string;
  parent_mission_id?: string | null;
  last_event_at?: number | null;
  started_at?: number;
  /** Linked projects of this conversation, newest link first when present. */
  conversation_projects?: readonly string[] | null;
};

export type WorkProjectDelegation = {
  agent_name: string;
  started_at?: number;
};

export type WorkProjectActive = {
  name: string;
  project: string | null;
  at: number;
  mission_id?: string;
};

export type WorkProjectTask = {
  agent_name: string;
  project?: string | null;
};

export type WorkProjectsInput = {
  agentName: string;
  /** The open conversation; its children point here via `parent_mission_id`. */
  missionId: string | null;
  /**
   * True while the stack sits beside an open chat: an absent `missionId` then
   * means a blank chat, not "count every past mission of the agent".
   */
  openConversation?: boolean;
  /**
   * Projects linked to the open conversation (`conversation_projects`), newest
   * link first. Worker activity can still outrank a quieter linked project.
   */
  conversationProjects?: readonly string[] | null;
  delegations: readonly WorkProjectDelegation[];
  missions: readonly WorkProjectMission[];
  active: readonly WorkProjectActive[];
  tasks?: readonly WorkProjectTask[];
  projectByAgent: ReadonlyMap<string, string | null>;
};

function bump(into: Map<string, number>, slug: string | null | undefined, at: number): void {
  if (!slug) return;
  const prev = into.get(slug) ?? 0;
  if (at >= prev) into.set(slug, at);
}

/**
 * Projects of `agentName`'s workers, newest activity first, capped.
 * An agent that already has a project is out of scope: the caller keeps
 * that one and never asks here.
 */
export function workProjectsOf(input: WorkProjectsInput): WorkProjectHit[] {
  const bySlug = new Map<string, number>();
  // An open conversation owns only its own children: counting every mission of
  // the agent made a fresh General chat show the projects of older chats. With
  // no conversation open, the agent's missions keep the work of one that ended.
  const ownMissionIds = new Set(
    input.missionId
      ? [input.missionId]
      : input.openConversation
        ? []
        : input.missions.filter((m) => m.agent_name === input.agentName).map((m) => m.id),
  );

  // Linked projects of this chat (newest link first): enough for the stack to
  // show the project before any worker has started, and to keep it after they end.
  const linked = input.conversationProjects ?? [];
  linked.forEach((slug, i) => {
    bump(bySlug, slug, Math.max(0, linked.length - i));
  });

  const childAgents = new Set<string>();

  for (const m of input.missions) {
    if (!m.parent_mission_id || !ownMissionIds.has(m.parent_mission_id)) continue;
    childAgents.add(m.agent_name);
    bump(
      bySlug,
      input.projectByAgent.get(m.agent_name) ?? null,
      m.last_event_at ?? m.started_at ?? 0,
    );
  }

  for (const d of input.delegations) {
    childAgents.add(d.agent_name);
    bump(bySlug, input.projectByAgent.get(d.agent_name) ?? null, d.started_at ?? 0);
  }

  for (const a of input.active) {
    if (!a.project) continue;
    const childMission = a.mission_id
      ? input.missions.find((m) => m.id === a.mission_id)
      : undefined;
    const isChild = (childMission?.parent_mission_id && ownMissionIds.has(childMission.parent_mission_id))
      || childAgents.has(a.name);
    if (!isChild) continue;
    childAgents.add(a.name);
    bump(bySlug, a.project, a.at);
  }

  for (const task of input.tasks ?? []) {
    if (!childAgents.has(task.agent_name)) continue;
    bump(bySlug, task.project || input.projectByAgent.get(task.agent_name) || null, 0);
  }

  return [...bySlug.entries()]
    .map(([slug, at]) => ({ slug, at }))
    .sort((a, b) => b.at - a.at || a.slug.localeCompare(b.slug))
    .slice(0, WORK_PROJECTS_CAP);
}

/** The project the stack opens on: the pick when it is still in the list, else the newest. */
export function pickWorkProject(hits: readonly WorkProjectHit[], picked: string | null | undefined): string | null {
  if (picked && hits.some((h) => h.slug === picked)) return picked;
  return hits[0]?.slug ?? null;
}
