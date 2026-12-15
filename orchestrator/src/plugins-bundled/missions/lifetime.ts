/**
 * Whether a mission's on-disk folders are still live for retention purges.
 */
import { dbApi, generalStore } from '../../db.js';

/**
 * Deletes the chat attachments of missions finished long enough ago.
 *
 * The decision is never taken on age alone: a directory is named after its
 * mission, and the lifetime below is read from the database. A running
 * mission — including one a resume brought back to life, which `reopenMission`
 * puts back to `running` with a null `ended_at` — is never touched, whatever
 * its age. That is the whole point of naming the directories: a blind cleanup
 * could always delete a file an agent still needs.
 *
 * A pinned mission, and every General mission, stay live forever for purge:
 * their native provider sessions (and chat attachments / mission tmp) must
 * survive retention. Every purge that reads this lifetime then keeps them.
 */
export function missionLifetime(missionId: string): { live: boolean; endedAt: number | null } | null {
  const mission = dbApi.getMission(missionId);
  // P13: a General conversation's files wait for its first spawn (no row yet): never an orphan.
  if (!mission) return generalStore.isConversation(missionId) ? { live: true, endedAt: null } : null;
  if (mission.pinned || generalStore.isGeneralMission(missionId)) {
    return { live: true, endedAt: mission.ended_at };
  }
  return { live: mission.status === 'running' || mission.ended_at == null, endedAt: mission.ended_at };
}
