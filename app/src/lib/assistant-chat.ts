/**
 * The assistant beside Timon (`orchestrator/src/user-origin.ts`): it reads the
 * General's conversation from outside and writes into it under its own name.
 * The person can write to it from the composer; no agent receives that.
 */

/** Its name on this side of the app; the daemon keeps its own constant. */
export const ASSISTANT_NAME = 'Claudi';
/** The origin kind of what it writes. */
export const ASSISTANT_ORIGIN_KIND = 'assistant';
/** The daemon's ceiling for one line (`chat-note-routes.ts`). */
export const ASSISTANT_NOTE_MAX_CHARS = 20_000;

/** Only the General's conversation offers it: the install's orchestrator, outside any project. */
export function offersAssistant(agent: { role?: string | null; project?: string | null }): boolean {
  return agent.role === 'orchestrator' && !agent.project;
}
