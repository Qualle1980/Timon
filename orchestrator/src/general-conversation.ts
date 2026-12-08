/**
 * Who counts as the General for its memory. Two kinds of mission do: a P13 General mission
 * (`general_missions`), and the person's own conversation with the main agent, which IS the
 * General on a machine that runs it in its own slot (see `fenced-landing.ts`). Both may search the
 * person's vault and keep a note in its inbox at once; a worker, a task, a sub-agent or a routine
 * may not. The same rule pins the conversation's permission level (`mission-permission-mode.ts`).
 */
import { dbApi, generalStore } from './db.js';
import { mainConversationRow } from './general-permission-ceiling.js';
import { mainAgentName } from './main-agent.js';

/** Whether `missionId` is a P13 General mission or the person's conversation with the main agent. */
export function isGeneralConversation(missionId: string): boolean {
  if (!missionId) return false;
  if (generalStore.isGeneralMission(missionId)) return true;
  return mainConversationRow(dbApi.getMission(missionId), mainAgentName);
}

/**
 * A person wrote into `missionId` or started it: when it is a General conversation it becomes
 * their current one (`current_main_conversation`), where returns of the General's work go from
 * now on. Callers pass only a person's own message, never a wake, a worker or a token.
 */
export function notePersonTurn(missionId: string): void {
  if (!isGeneralConversation(missionId)) return;
  const mission = dbApi.getMission(missionId);
  if (mission) dbApi.setCurrentMainConversation(mission.owner_user_id, mission.id);
}

/** The main agent's own conversation that is not a P13 General mission: it keeps its whole catalog. */
export function isMainConversationOnly(missionId: string): boolean {
  if (!missionId || generalStore.isGeneralMission(missionId)) return false;
  return mainConversationRow(dbApi.getMission(missionId), mainAgentName);
}
