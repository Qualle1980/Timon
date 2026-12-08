/**
 * A person's message shown as soon as they send it, before the mission's own
 * `user` event arrives (live test 7, L7-6: a new General chat waited ~10 s).
 * When that event lands, the optimistic bubble is replaced so the thread
 * never shows the same turn twice.
 */

/** The bubble waiting for the mission's matching user event. */
export type OptimisticUserPending = {
  id: string;
  text: string;
};

/** Whether the incoming user event is the turn already painted optimistically. */
export function optimisticUserMatches(
  pending: OptimisticUserPending | null | undefined,
  incomingText: string,
): boolean {
  if (!pending) return false;
  const sent = pending.text.trim();
  if (!sent) return false;
  const incoming = incomingText.trim();
  // Equal, or the daemon prepended host context ahead of the same words.
  return incoming === sent || incoming.endsWith(sent);
}

/**
 * Put the mission's user message in place of the optimistic bubble when the
 * text matches; otherwise append it. The caller clears the pending marker
 * when `absorbed` is true.
 */
export function absorbOptimisticUserMessage<M extends { id: string }>(
  messages: readonly M[],
  pending: OptimisticUserPending | null | undefined,
  incomingText: string,
  replacement: M,
): { messages: M[]; absorbed: boolean } {
  if (!optimisticUserMatches(pending, incomingText) || !pending) {
    return { messages: [...messages, replacement], absorbed: false };
  }
  const idx = messages.findIndex((m) => m.id === pending.id);
  if (idx < 0) return { messages: [...messages, replacement], absorbed: false };
  const next = messages.slice();
  next[idx] = replacement;
  return { messages: next, absorbed: true };
}

/** Drop a pending optimistic bubble (send failed, view cleared). */
export function dropOptimisticUserMessage<M extends { id: string }>(
  messages: readonly M[],
  pending: OptimisticUserPending | null | undefined,
): M[] {
  if (!pending) return messages.slice();
  return messages.filter((m) => m.id !== pending.id);
}
