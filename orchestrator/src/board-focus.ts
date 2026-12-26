/**
 * The cockpit's board (formerly `/general`'s) follows the project the main agent creates (the maintainer,
 * 05/12/2026): handed a new project, the General starts it and the person sees its board at once,
 * without picking it in the project menu. Only the main agent's own missions move the board, and only their owner's: a worker
 * or a project orchestrator creating a project changes nobody's screen.
 */
import type { Request } from 'express';
import { bus } from './bus.js';
import { dbApi } from './db.js';
import { mainAgentName } from './main-agent.js';

/** The owner whose board follows this request, when it comes from a mission of the main agent. */
export function boardOwnerOfMainAgentRequest(req: Request): string | null {
  const auth = req.auth;
  if (!auth || auth.kind !== 'api-token' || !auth.missionId) return null;
  const mission = dbApi.getMission(auth.missionId);
  const main = mainAgentName();
  if (!mission || !main || !mission.owner_user_id) return null;
  if (mission.agent_name.toLowerCase() !== main.toLowerCase()) return null;
  return mission.owner_user_id;
}

/** Points the owner's board at `project`. Never throws: the creation or link it follows already succeeded. */
export function focusBoardAfterCreate(req: Request, project: string): void {
  try {
    const owner = boardOwnerOfMainAgentRequest(req);
    if (owner) bus.publish({ kind: 'board_focus', ownerUserId: owner, project });
  } catch (err) {
    console.warn(`[board-focus] not moved to ${project}: ${(err as Error).message}`);
  }
}
