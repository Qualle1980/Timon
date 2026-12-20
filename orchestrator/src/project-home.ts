/**
 * Where the returns of a project go: into the main chat of that project, not into whatever chat the
 * person has open for another one (owner decision 2026-12-20). The General has one place to work
 * in, so "the current conversation" (`current_main_conversation`) stays a single pointer that only
 * a person moves. This file adds the one exception: for the matters of its own project, that
 * project's main chat counts as current too.
 *
 * A chat working that way works unattended. The person always comes first: their message into
 * another chat ends its turn, and `noteInterruptedDelivery` makes sure it goes on afterwards.
 */
import { randomUUID } from 'node:crypto';
import { dbApi, generalStore, type AgentMessageRow, type MissionRow, type TaskRow } from './db.js';
import { loadConfig } from './agent-config.js';
import { isGeneralConversation } from './general-conversation.js';
import { mainAgentName } from './main-agent.js';
import { mainProjectConversation } from './project-conversations.js';
import { listProjects } from './projects.js';
import { taskProjectSlug } from './task-project.js';

/** The chat a project's returns go to. `current`: it is the person's current conversation anyway. */
export type ProjectHome = { readonly project: string; readonly missionId: string };

/** How long a chat that could not be resumed is left out, so its returns go where they went before. */
const UNUSABLE_MS = 10 * 60_000;
const unusable = new Map<string, number>();

/** `missionId` could not be resumed: for a while its project's returns take the route without projects. */
export function markProjectHomeUnusable(missionId: string): void {
  unusable.set(missionId, Date.now() + UNUSABLE_MS);
}

function isUnusable(missionId: string): boolean {
  const until = unusable.get(missionId);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  unusable.delete(missionId);
  return false;
}

/**
 * A chat a delivery may wake as the General: a conversation of a person with the main agent. Not
 * one Timon opened itself (`wake`): it may be filed under a project, but the General's single
 * place is not handed over to it, and it would run beside the person's chat.
 */
function wakeableChat(missionId: string): boolean {
  return isGeneralConversation(missionId) && !generalStore.isGeneralMission(missionId);
}

/**
 * The main chat of `project` for `ownerUserId`, when it is another one than their current
 * conversation. Null means "as without projects": no current conversation is noted, the current one
 * belongs to the project itself, the project is gone, or it has no chat that could take the
 * message (none, stopped by the person, nothing to resume).
 */
export function projectHome(project: string, ownerUserId: string | null): ProjectHome | null {
  const agent = mainAgentName();
  const current = dbApi.currentMainConversation(ownerUserId);
  if (!agent || !current || !dbApi.getMission(current)) return null;
  if (dbApi.projectsOfConversation(current).includes(project)) return null;
  if (!dbApi.getProjectRow(project) && !listProjects().includes(project)) return null;
  const chat = mainProjectConversation(project, { agent, viewer: null, ownerUserId, only: wakeableChat });
  if (!chat || chat.id === current || isUnusable(chat.id)) return null;
  const mission = dbApi.getMission(chat.id);
  if (!mission || (mission.owner_user_id ?? null) !== ownerUserId) return null;
  if (mission.interrupted_reason === 'user_stop' || !mission.session_id) return null;
  return { project, missionId: mission.id };
}

/** The project of a task: its own field, else the one of the agent it is assigned to. */
export function projectOfTaskRow(task: TaskRow): string | null {
  if (task.project) return task.project;
  try { return taskProjectSlug(task, loadConfig(task.agent_name)); } catch { return null; }
}

/** The project a worker's mission belongs to, and its home for the worker's owner. */
export function projectHomeOfMission(missionId: string): ProjectHome | null {
  const task = dbApi.getTaskByMission(missionId);
  const project = task ? projectOfTaskRow(task) : null;
  return project ? projectHome(project, dbApi.getMission(missionId)?.owner_user_id ?? null) : null;
}

function payloadOf(msg: AgentMessageRow): Record<string, unknown> {
  try {
    const p: unknown = JSON.parse(msg.payload);
    return p && typeof p === 'object' ? p as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** The project a message for the General is about: its task's, else the newest link of the chat that started the work. */
export function projectOfMessage(msg: AgentMessageRow, startedBy: MissionRow | null): string | null {
  const payload = payloadOf(msg);
  if (typeof payload.project === 'string') return payload.project;
  const taskId = typeof payload.task_id === 'string' ? payload.task_id : dbApi.getMission(msg.from_mission)?.task_id ?? null;
  const task = taskId ? dbApi.getTask(taskId) : null;
  const ofTask = task ? projectOfTaskRow(task) : null;
  return ofTask ?? (startedBy ? dbApi.projectsOfConversation(startedBy.id)[0] ?? null : null);
}

/**
 * Whose project chat may take what was meant for `startedBy` (null: nobody's, the wake-mission path):
 * only work of the main agent's own conversations. Undefined: none.
 */
function ownerFor(msg: AgentMessageRow, startedBy: MissionRow | null): string | null | undefined {
  const main = mainAgentName();
  if (!main || msg.to_agent.toLowerCase() !== main.toLowerCase()) return undefined;
  if (!startedBy) return msg.owner_user_id ?? null;
  if (startedBy.agent_name.toLowerCase() !== main.toLowerCase() || generalStore.isGeneralMission(startedBy.id)) return undefined;
  // A chat, or a mission Timon opened to wake the General. A task or sub-mission keeps its own returns.
  if (!isGeneralConversation(startedBy.id) && startedBy.source_channel !== 'wake') return undefined;
  const own = startedBy.owner_user_id ?? null;
  return msg.owner_user_id && msg.owner_user_id !== own ? undefined : own;
}

/** The chat of its project this message goes to, null for the route without projects. */
export function projectHomeOfMessage(msg: AgentMessageRow, startedBy: MissionRow | null): ProjectHome | null {
  const owner = ownerFor(msg, startedBy);
  if (owner === undefined) return null;
  const project = projectOfMessage(msg, startedBy);
  return project ? projectHome(project, owner) : null;
}

/** Longest part of an interrupted message repeated in its continuation. */
const REPEATED_CHARS = 1_500;

/**
 * The person wrote elsewhere while `missionId` worked unattended: its turn is about to be ended. One
 * message for that chat, waiting like any other return, makes it go on once the General is free.
 * Written BEFORE the process is stopped, so a crash in between loses nothing. It repeats what the turn
 * was about: a process ended in its first seconds may not have kept it in its session.
 */
export function noteInterruptedDelivery(missionId: string): void {
  const mission = dbApi.getMission(missionId);
  if (!mission) return;
  const projects = dbApi.projectsOfConversation(missionId);
  const project = projects.find((p) => projectHome(p, mission.owner_user_id ?? null)?.missionId === missionId) ?? projects[0] ?? null;
  const about = new Set<string>();
  for (const id of dbApi.lastInputMessageIds(missionId)) {
    const msg = dbApi.getMessage(id);
    // Interrupted again while it went on: the original messages, not a copy of the copy.
    const before = msg ? payloadOf(msg).about : undefined;
    if (typeof before === 'string') for (const earlier of before.split(',')) { if (earlier) about.add(earlier); }
    else about.add(id);
  }
  const repeated = [...about].flatMap((id) => {
    const msg = dbApi.getMessage(id);
    if (!msg) return [];
    const p = payloadOf(msg);
    const text = typeof p.body === 'string' ? p.body : typeof p.summary === 'string' ? p.summary : msg.payload;
    return [`- ${typeof p.title === 'string' ? `${p.title}: ` : ''}${text.slice(0, REPEATED_CHARS)}`];
  });
  dbApi.enqueueMessage({
    id: randomUUID(),
    fromMission: missionId,
    ownerUserId: mission.owner_user_id ?? undefined,
    fromAgent: 'orchestrator-wake',
    toAgent: mission.agent_name,
    toMission: missionId,
    kind: 'notification',
    payload: JSON.stringify({
      kind: 'wake_recap',
      wake_reason: 'project_interrupted',
      title: 'Go on where you were interrupted',
      body: [
        'The person wrote in another chat while you worked here, so your turn was ended. Check what is already done, then go on.',
        ...(repeated.length ? ['You were handling:', ...repeated] : []),
      ].join('\n'),
      task_id: null,
      ...(project ? { project } : {}),
      about: [...about].join(','),
    }),
  });
}
