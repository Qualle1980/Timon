/**
 * A session its Windows job ended for reaching the memory limit
 * (`host.isolation.windows.jobMemoryMb`). The launcher ends the whole tree at
 * once, so the CLI writes no word of its own: the thread showed a bare exit
 * code and asked the person to check the sign-in, and the conversation stayed
 * dead until somebody noticed (2026-12-23 and 2026-12-24).
 *
 * This module says what such an end is and when the conversation goes on by
 * itself; `agent.ts` carries it out. Pure: no database, no process.
 */
import { WINFENCE_EXIT } from './host/windows-fence-binary.js';

/** `cause` of the `backend_failed` event. */
export const MEMORY_LIMIT_CAUSE = 'memory_limit';

/** Time for Windows to take the ended tree's memory back before the next one starts. */
export const MEMORY_RESUME_DELAY_MS = 10_000;

/** A second end this soon after a resume means the work itself does not fit: a person decides. */
export const MEMORY_RESUME_WINDOW_MS = 30 * 60_000;

/**
 * Whether the launcher ended the session at its memory limit. The exit code
 * alone is not enough: 75 is also a sysexits value a CLI may use. The launcher
 * always writes under its own name first; its closing line can be lost.
 */
export function endedAtMemoryLimit(exitCode: number | null, stderr: string): boolean {
  return exitCode === WINFENCE_EXIT.memory && stderr.includes('timon-winfence:');
}

/** Whether no resume of this kind was announced within the window. */
export function mayResumeAfterMemoryEnd(events: ReadonlyArray<{ type: string; timestamp: number; payload: string }>, now: number): boolean {
  return !events.some((e) => {
    if (e.type !== 'backend_failed' || now - e.timestamp >= MEMORY_RESUME_WINDOW_MS) return false;
    try { return (JSON.parse(e.payload) as { resuming?: unknown }).resuming === true; } catch { return false; }
  });
}

/** What the agent reads when its conversation goes on. */
export const MEMORY_RESUME_PROMPT = 'Your previous turn did not fail by itself: everything your session had started '
  + '(commands, servers, browsers, helpers) used more memory than the session may use, and Windows ended all of it at once. '
  + 'Timon resumed this conversation automatically. Helpers and background commands from before are gone. '
  + 'First check on disk what was finished, then continue the open work from there. Do not redo actions that already completed. '
  + 'Run heavy work (builds, tests, video, browsers) one at a time: a second end like this is not resumed automatically. '
  + 'Tell the person in one short sentence what happened and that you go on.';
