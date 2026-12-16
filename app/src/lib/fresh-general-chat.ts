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
import { focusHref, writeBoardFocus } from './board-project';

export const FRESH_GENERAL_CHAT_EVENT = 'timon:fresh-general-chat';

/**
 * Asks the General's chat card to open blank; `true` when a card took it. `project` is the
 * existing project the conversation is for (a project just created by hand), told to the General
 * with the first message; a "New project" chat has none, the project does not exist yet.
 */
export function dispatchFreshGeneralChat(target: EventTarget, project: string | null = null): boolean {
  // Cancelled by the card that handles it: nothing else says it was there.
  return !target.dispatchEvent(new CustomEvent(FRESH_GENERAL_CHAT_EVENT, { cancelable: true, detail: { project } }));
}

/** The card's side: opens blank and marks the request as taken. */
export function onFreshGeneralChat(target: EventTarget, open: (project: string | null) => void): () => void {
  const listener = (e: Event) => {
    e.preventDefault();
    const project = (e as CustomEvent<{ project?: unknown } | null>).detail?.project;
    open(typeof project === 'string' && project ? project : null);
  };
  target.addEventListener(FRESH_GENERAL_CHAT_EVENT, listener);
  return () => target.removeEventListener(FRESH_GENERAL_CHAT_EVENT, listener);
}

/** How long a request waits for the cockpit's card to mount after the page changed. */
const PENDING_MS = 15_000;
let pending: { project: string | null; at: number } | null = null;

/**
 * A blank chat asked for from a page that has no General card (the Projects page): the cockpit
 * the person is sent to takes it when its card mounts, and only once.
 */
export function queueFreshGeneralChat(project: string | null, now = Date.now()): void {
  pending = { project, at: now };
}

/** What `queueFreshGeneralChat` left, once; null when nothing waits or it went stale. */
export function takeQueuedFreshGeneralChat(now = Date.now()): { project: string | null } | null {
  const taken = pending;
  pending = null;
  return taken && now - taken.at <= PENDING_MS ? { project: taken.project } : null;
}

export const OPEN_PROJECT_CHAT_EVENT = 'timon:open-project-chat';

/** Asks the General's chat card to open the last chat of `project`; `true` when a card took it. */
export function dispatchOpenProjectChat(target: EventTarget, project: string): boolean {
  return !target.dispatchEvent(new CustomEvent(OPEN_PROJECT_CHAT_EVENT, { cancelable: true, detail: { project } }));
}

/** The card's side: opens that project's chat and marks the request as taken. */
export function onOpenProjectChat(target: EventTarget, open: (project: string) => void): () => void {
  const listener = (e: Event) => {
    const project = (e as CustomEvent<{ project?: unknown } | null>).detail?.project;
    if (typeof project !== 'string' || !project) return;
    e.preventDefault();
    open(project);
  };
  target.addEventListener(OPEN_PROJECT_CHAT_EVENT, listener);
  return () => target.removeEventListener(OPEN_PROJECT_CHAT_EVENT, listener);
}

let pendingProjectChat: { project: string; at: number } | null = null;

/** A project chat asked for from a page that has no General card; the cockpit takes it when its card mounts. */
export function queueOpenProjectChat(project: string, now = Date.now()): void {
  pendingProjectChat = { project, at: now };
}

/** What `queueOpenProjectChat` left, once; null when nothing waits or it went stale. */
export function takeQueuedOpenProjectChat(now = Date.now()): { project: string } | null {
  const taken = pendingProjectChat;
  pendingProjectChat = null;
  return taken && now - taken.at <= PENDING_MS ? { project: taken.project } : null;
}

/**
 * The person picked a project (the cockpit's menu, the Projects page): it is the board's pick, the
 * cockpit shows it, and the General's chat opens that project's last chat, a blank one for it when
 * there is none. On the cockpit the card answers in place; from another page the cockpit is opened
 * and its card takes the request when it mounts. Nothing of the chat that was open is stopped.
 */
export function openProjectChat(slug: string, storage: Pick<Storage, 'setItem' | 'removeItem'> | null): void {
  if (typeof window === 'undefined') return;
  writeBoardFocus(storage, slug);
  if (!dispatchOpenProjectChat(window, slug)) queueOpenProjectChat(slug);
  requestNavigation(focusHref(slug));
}

/**
 * A project the person has just created by hand: it is the board's pick at once, the cockpit
 * shows it, and the General's chat opens blank for it. The General then knows which project is
 * meant and does not create a second one. On the cockpit the card answers in place; from another
 * page the cockpit is opened and its card takes the request when it mounts.
 */
export function openProjectWithFreshGeneralChat(slug: string, storage: Pick<Storage, 'setItem' | 'removeItem'> | null): void {
  if (typeof window === 'undefined') return;
  writeBoardFocus(storage, slug);
  if (!dispatchFreshGeneralChat(window, slug)) queueFreshGeneralChat(slug);
  requestNavigation(focusHref(slug));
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
