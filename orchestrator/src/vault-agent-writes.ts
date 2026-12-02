/**
 * The librarian writes its documentation straight into the vault with its own file tools, past
 * `rememberNote` and past the proposal flow. Without a record, a search would report those notes
 * as written by the person. When a documentation mission ends, however it ends, every note of the
 * active vault changed since that mission started is recorded as agent-written: the search then
 * reports it as `agent` until the person edits it (a new hash) or approves a proposal for it.
 *
 * A note the person happens to edit in the same window is recorded too. That errs on the safe
 * side: `agent` only means "not reviewed", and the person's next edit lifts it.
 */
import { readFileSync, statSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { bus, type BusEvent } from './bus.js';
import { dbApi } from './db.js';
import { configuredVaultRoot, recordAgentWrite, walkNotes } from './vault.js';

/** File systems store modification times coarsely (FAT: 2 s); a note written right at the start still counts. */
const MTIME_SLACK_MS = 2_000;

/**
 * Records the notes of `root` modified at or after `sinceMs` as agent-written.
 * Returns the vault-relative paths it recorded.
 */
export function recordVaultWritesSince(root: string, sinceMs: number): string[] {
  const recorded: string[] = [];
  for (const abs of walkNotes(root)) {
    let mtime: number;
    try { mtime = statSync(abs).mtimeMs; } catch { continue; }
    if (mtime < sinceMs - MTIME_SLACK_MS) continue;
    let text: string;
    try { text = readFileSync(abs, 'utf8'); } catch { continue; }
    const rel = relative(root, abs).split(sep).join('/');
    recordAgentWrite(rel, text);
    recorded.push(rel);
  }
  return recorded;
}

/** Records the vault writes of one ended mission when it ran a documentation task. */
export function recordDocMissionWrites(missionId: string): string[] {
  const mission = dbApi.getMission(missionId);
  if (!mission) return [];
  // A dispatched task names its mission (`tasks.mission_id`); `missions.task_id` is only filled
  // for a mission spawned under a parent, so both ways are read.
  const task = (mission.task_id ? dbApi.getTask(mission.task_id) : undefined) ?? dbApi.getTaskByMission(missionId);
  if (task?.type !== 'doc') return [];
  const root = configuredVaultRoot();
  if (!root) return [];
  return recordVaultWritesSince(root, mission.started_at);
}

/** Listens for the end of documentation missions. Returns the unsubscribe. */
export function watchDocMissionWrites(): () => void {
  const onEvent = (ev: BusEvent): void => {
    if (ev.kind !== 'mission_complete') return;
    try {
      const recorded = recordDocMissionWrites(ev.missionId);
      if (recorded.length) console.log(`[vault] ${recorded.length} note(s) of doc mission ${ev.missionId} recorded as agent-written`);
    } catch (err) {
      console.error(`[vault] could not record the notes of doc mission ${ev.missionId}: ${(err as Error).message}`);
    }
  };
  bus.on('event', onEvent);
  return () => { bus.off('event', onEvent); };
}
