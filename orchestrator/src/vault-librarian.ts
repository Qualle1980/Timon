/**
 * The librarian's way to the person's vault when its mission runs in a worker slot (B7, App-Test 8).
 *
 * WHY. A doc task told the librarian to write files relative to its working folder, "the vault
 * root". In the Windows worker fence the working folder is the slot, and the slot account reaches
 * no data drive: the notes landed in the slot and were lost. Opening the vault folder to the slot
 * account would open it to every mission that ever runs in that slot (the account is shared), and
 * running the librarian unfenced would hand a mission that reads other agents' records the
 * operator's whole account. So the librarian goes through the daemon instead: it reads with
 * `vault_map` / `vault_search` and writes with `vault_propose`, which stores a proposal a person
 * approves; nothing is written by the mission itself.
 *
 * Only the mission of a `doc` task held by an agent with the librarian role qualifies, and only
 * while a vault is configured: every other worker keeps the General-only rule of the vault routes.
 */
import { loadConfig } from './agent-config.js';
import { dbApi } from './db.js';
// At the first launch the task is named by the mission's source alone (C16): `mission-task.ts`.
import { taskOfMission } from './mission-task.js';
import { configuredVaultRoot } from './vault-root.js';

/** Whether `missionId` is the mission of a librarian's `doc` task, with a vault configured. */
export function isVaultLibrarianMission(missionId: string | null | undefined): boolean {
  if (!missionId || !configuredVaultRoot()) return false;
  const mission = dbApi.getMission(missionId);
  if (!mission) return false;
  const task = taskOfMission(mission);
  // The task's own agent: a mission of another agent attached to the task does not qualify.
  if (!task || task.type !== 'doc' || task.agent_name !== mission.agent_name) return false;
  try {
    return loadConfig(task.agent_name).role === 'librarian';
  } catch {
    return false;
  }
}
