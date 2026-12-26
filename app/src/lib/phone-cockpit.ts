'use client';

/**
 * What the cockpit's head shows on a phone: the chat fills the first pane, everything else sits in
 * the second one, so the head has to say when something there waits on the person. The "Needs you"
 * card reads that list anyway and leaves its total here; a second set of requests would only repeat it.
 */
import { useSyncExternalStore } from 'react';

let total = 0;
const listeners = new Set<() => void>();

/** Called by the card with its total, and with 0 when it leaves the screen. */
export function publishNeedsYou(next: number): void {
  if (next === total) return;
  total = next;
  for (const listener of listeners) listener();
}

export function readNeedsYou(): number {
  return total;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useNeedsYouTotal(): number {
  return useSyncExternalStore(subscribe, readNeedsYou, () => 0);
}

/** Marks the pane with everything beside the chat. */
export const MORE_PANE_ATTR = 'data-cockpit-more';

type Pane = Pick<HTMLElement, 'offsetWidth'> & { parentElement: Pick<HTMLElement, 'scrollLeft'> | null };

/** Whether the second pane is the one on screen: more than half of the way swiped. */
export function moreIsOpen(pane: Pane): boolean {
  return (pane.parentElement?.scrollLeft ?? 0) > pane.offsetWidth / 2;
}
