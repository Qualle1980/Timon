/**
 * When the turn that runs now began, for the screens that say how long a mission has been at it.
 *
 * A chat is one mission for days: `started_at` is its first start, not the person's last message,
 * so a duration counted from it grew by the hour ("1332 min" for a question asked a minute ago).
 * The live process knows its turn (`turnSince`, set when a message or a wake begins it); the list
 * reads that one clock, so the line, the Jobs tab, the dashboard and the places agree and survive a
 * reload or a second window (the daemon holds it, not the page).
 */
export type LiveTurn = { readonly turnActive: boolean; readonly turnSince: number };

/** Epoch ms the running turn began; null when no turn runs or the daemon holds no process for it. */
export function currentTurnStart(turn: LiveTurn | null | undefined): number | null {
  return turn && turn.turnActive && Number.isFinite(turn.turnSince) ? turn.turnSince : null;
}
