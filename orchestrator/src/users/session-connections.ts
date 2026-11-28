/**
 * The long-lived connections a browser session holds open on this daemon (today: the General's
 * event stream). A session is checked when a connection OPENS; logout deletes the session row,
 * but a stream already open would go on delivering the previous person's events (p13s7codex4 H2).
 * Each such connection registers here and is closed when its session logs out. Other ends of a
 * session (expiry, password change, account disabled) are caught by the connection's own
 * periodic re-check.
 *
 * A pure registry keyed by the session's token hash: it knows nothing of the sessions table.
 */
type Close = () => void;

const live = new Map<string, Set<Close>>();

/** Registers one open connection of a session. Returns the function that forgets it. */
export function trackSessionConnection(tokenHash: string, close: Close): () => void {
  let set = live.get(tokenHash);
  if (!set) {
    set = new Set();
    live.set(tokenHash, set);
  }
  set.add(close);
  return () => {
    const current = live.get(tokenHash);
    if (!current) return;
    current.delete(close);
    if (current.size === 0) live.delete(tokenHash);
  };
}

/** Closes every open connection of one session. Returns how many were closed. */
export function closeSessionConnections(tokenHash: string): number {
  const set = live.get(tokenHash);
  if (!set) return 0;
  live.delete(tokenHash);
  let closed = 0;
  for (const close of set) {
    try {
      close();
    } catch {
      // A connection already half gone: nothing left to close.
    }
    closed++;
  }
  return closed;
}
