/**
 * The General's quiet ending (the daemon's `silent-answer.ts`): an answer it marked `timon_silent`
 * draws no bubble and is not read aloud. The history keeps it.
 */
const SILENT_ANSWER = 'NO_UPDATE';

export function isSilentPayload(payload: unknown): boolean {
  return (payload as { timon_silent?: unknown } | null | undefined)?.timon_silent === true;
}

/** A note Timon sent the agent on its own (`origin.quiet`): the thread draws no bubble for it. */
export function isQuietNote(payload: unknown): boolean {
  return (payload as { origin?: { quiet?: unknown } | null } | null | undefined)?.origin?.quiet === true;
}

/** The provisional bubble's text: empty while what was typed so far may still be the quiet word. */
export function visibleStreamText(text: string): string {
  return SILENT_ANSWER.startsWith(text.trim()) ? '' : text;
}
