/**
 * The assistant's terminal in the island workspace: a popup kept on every page,
 * opened by its button, and once by itself when the window starts. Pure of
 * React and of the DOM, like `terminal-open.ts`.
 */
import type { IslandParams, IslandTab, TabId } from './island-tree';
import { TERMINAL_ISLAND_CONTENT } from './terminal-open';
import { ASSISTANT_SCOPE, type TerminalAssistant, type TerminalSession } from './terminal-web';

export type AssistantDeps = {
  /** The running session, or a new one (the program ended or never started). */
  start: () => Promise<TerminalSession>;
  /** The workspace's tabs, read after `start` answered. */
  tabs: () => readonly IslandTab[];
  retarget: (tabId: TabId, params: IslandParams) => boolean;
  activate: (tabId: TabId) => void;
  /** Opens the content as a popup kept on every page. */
  show: (content: { type: string; params: { scope: string; sessionId: string } }) => boolean;
};

export function assistantTab(tabs: readonly IslandTab[]): IslandTab | null {
  return tabs.find((tab) => tab.content.type === TERMINAL_ISLAND_CONTENT && tab.content.params.scope === ASSISTANT_SCOPE) ?? null;
}

/**
 * Puts the assistant on screen. A tab already there is reused (and moved to the
 * new session when the old one ended); `activate` brings it forward, which the
 * automatic open does not: what the user folded away stays folded.
 * Returns the session shown, or null when the workspace refused.
 */
export async function showAssistant(deps: AssistantDeps, activate: boolean): Promise<string | null> {
  const session = await deps.start();
  const params = { scope: ASSISTANT_SCOPE, sessionId: session.id };
  const tab = assistantTab(deps.tabs());
  if (!tab) return deps.show({ type: TERMINAL_ISLAND_CONTENT, params }) ? session.id : null;
  if (tab.content.params.sessionId !== session.id && !deps.retarget(tab.id, params)) return null;
  if (activate) deps.activate(tab.id);
  return session.id;
}

/** Pages before or outside the signed-in app: nothing opens by itself there. */
const QUIET_PATHS = ['/login', '/onboarding', '/setup', '/invite', '/confirm-email'];

/**
 * Whether to open the assistant by itself. `done` is the window's memory: one
 * automatic open per start, so closing it by hand keeps it closed. `wait`
 * means not here or not yet: a later page may still do it.
 */
export function autoOpenStep(input: {
  assistant: TerminalAssistant | null;
  done: boolean;
  present: boolean;
  narrow: boolean;
  path: string;
}): 'open' | 'wait' | 'skip' {
  if (input.done || !input.assistant?.autoOpen) return 'skip';
  if (QUIET_PATHS.some((p) => input.path === p || input.path.startsWith(`${p}/`))) return 'wait';
  return input.present && !input.narrow ? 'open' : 'wait';
}
