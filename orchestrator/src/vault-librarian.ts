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
import { dbApi, type TaskRow } from './db.js';
import { configuredVaultRoot } from './vault-root.js';

/**
 * The task a mission works on. The dispatcher links the task only after the first launch
 * (`setMissionLineage` follows `spawnAgent`), so at that launch the task is named by the mission's
 * source alone (C16: the doc missions started without the vault reads). The source is trusted only
 * with the claim the dispatcher still holds on that task: a random id posed by the daemon, which a
 * mission launched by hand with the same `source_meta` does not have.
 */
function taskOfMission(mission: { task_id: string | null; source_channel: string | null; source_meta: string | null }): TaskRow | null {
  if (mission.task_id) return dbApi.getTask(mission.task_id) ?? null;
  if (mission.source_channel !== 'dispatcher' || !mission.source_meta) return null;
  let meta: { task_id?: unknown; claim?: unknown };
  try { meta = JSON.parse(mission.source_meta) as typeof meta; } catch { return null; }
  if (!meta || typeof meta.task_id !== 'string' || typeof meta.claim !== 'string' || !meta.claim) return null;
  const task = dbApi.getTask(meta.task_id);
  return task && task.status === 'IN_PROGRESS' && !task.mission_id && task.dispatch_claim === meta.claim ? task : null;
}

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
