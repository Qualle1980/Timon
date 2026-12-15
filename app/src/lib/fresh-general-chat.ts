/**
 * "New project" in the cockpit's project picker: a blank chat with the General.
 *
 * It reuses the blank-conversation path of the New conversation button: the
 * chat card remounts with `initialFresh`, so nothing is created and no mission
 * starts until the first message is sent. A mission the General is running
 * keeps running (the view just stops following it, as with New conversation).
 */
import { requestNavigation } from './navigate-proposals';
import { freshGeneralChatHref } from './new-mission-agents';
import { mainAgentOf, type MainAgentCandidate } from './main-agent';

export const FRESH_GENERAL_CHAT_EVENT = 'timon:fresh-general-chat';

/** Asks the General's chat card to open blank; `true` when a card took it. */
export function dispatchFreshGeneralChat(target: EventTarget): boolean {
  // Cancelled by the card that handles it: nothing else says it was there.
  return !target.dispatchEvent(new CustomEvent(FRESH_GENERAL_CHAT_EVENT, { cancelable: true }));
}

/** The card's side: opens blank and marks the request as taken. */
export function onFreshGeneralChat(target: EventTarget, open: () => void): () => void {
  const listener = (e: Event) => {
    e.preventDefault();
    open();
  };
  target.addEventListener(FRESH_GENERAL_CHAT_EVENT, listener);
  return () => target.removeEventListener(FRESH_GENERAL_CHAT_EVENT, listener);
}

/**
 * Opens a blank General chat: in the cockpit's chat card when there is one,
 * else on the `/chat` page (the way a new project does it).
 */
export async function openFreshGeneralChat(): Promise<void> {
  if (typeof window === 'undefined') return;
  if (dispatchFreshGeneralChat(window)) return;
  try {
    const r = await fetch('/api/ui/agents', { cache: 'no-store' });
    if (!r.ok) return;
    const body = await r.json() as { agents?: MainAgentCandidate[] };
    const href = freshGeneralChatHref(mainAgentOf(Array.isArray(body.agents) ? body.agents : []));
    if (href) requestNavigation(href);
  } catch { /* navigate only when we know the General */ }
}
