/**
 * What the top bar knows about the assistant, asked from the daemon every few
 * seconds while the page is visible. One watch for the whole window: every
 * page mounts its own top bar, and they share this timer. The id of the last
 * notice the user clicked is kept in the browser, so it neither blinks again
 * after a reload nor in another window.
 */
import { machineKey, machineLocalStorage } from './machines/machine-storage';
import { fetchTerminalAssistant, type AssistantNotice, type TerminalAssistant } from './terminal-web';

export const NOTICE_POLL_MS = 5_000;
export const NOTICE_SEEN_KEY = 'timon:assistant-notice-seen';

export function isNewNotice(notice: AssistantNotice | null | undefined, seenId: string | null): boolean {
  return !!notice && notice.id !== seenId;
}

export type AssistantSnapshot = { assistant: TerminalAssistant | null; seenId: string | null };

export type AssistantWatchDeps = {
  fetch: () => Promise<TerminalAssistant | null>;
  visible: () => boolean;
  /** Calls back on visibility changes; returns how to stop listening. */
  onVisibility: (listener: () => void) => () => void;
  readSeen: () => string | null;
  writeSeen: (id: string) => void;
  /** Calls back when another window wrote the seen id. */
  onSeenElsewhere: (listener: () => void) => () => void;
  every: (run: () => void, ms: number) => () => void;
};

export function createAssistantWatch(deps: AssistantWatchDeps) {
  const empty: AssistantSnapshot = { assistant: null, seenId: null };
  let state = empty;
  const listeners = new Set<() => void>();
  let stopTimer: (() => void) | null = null;
  let stopListening: (() => void) | null = null;
  let asking = false;

  const publish = (next: AssistantSnapshot): void => {
    // The same answer every few seconds must not re-render anything.
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    for (const listener of listeners) listener();
  };
  const ask = async (): Promise<void> => {
    if (asking) return;
    asking = true;
    try {
      const assistant = await deps.fetch();
      publish({ ...state, assistant });
    } catch {
      // A missed poll keeps the last answer; the next one tries again.
    } finally {
      asking = false;
    }
  };
  const pace = (): void => {
    stopTimer?.();
    stopTimer = null;
    if (!deps.visible()) return;
    void ask();
    stopTimer = deps.every(() => { void ask(); }, NOTICE_POLL_MS);
  };

  return {
    snapshot: (): AssistantSnapshot => state,
    serverSnapshot: (): AssistantSnapshot => empty,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      if (listeners.size === 1) {
        const offVisibility = deps.onVisibility(pace);
        const offSeen = deps.onSeenElsewhere(() => publish({ ...state, seenId: deps.readSeen() }));
        stopListening = () => { offVisibility(); offSeen(); };
        publish({ ...state, seenId: deps.readSeen() });
        pace();
      }
      return () => {
        if (!listeners.delete(listener) || listeners.size > 0) return;
        stopTimer?.();
        stopTimer = null;
        stopListening?.();
        stopListening = null;
      };
    },
    markSeen(id: string): void {
      deps.writeSeen(id);
      publish({ ...state, seenId: id });
    },
  };
}

export const assistantWatch = createAssistantWatch({
  fetch: () => fetchTerminalAssistant(),
  visible: () => document.visibilityState === 'visible',
  onVisibility: (listener) => {
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
  },
  // A browser that refuses storage still shows the button.
  readSeen: () => {
    try { return machineLocalStorage()?.getItem(NOTICE_SEEN_KEY) ?? null; } catch { return null; }
  },
  writeSeen: (id) => {
    try { machineLocalStorage()?.setItem(NOTICE_SEEN_KEY, id); } catch { /* seen for this window only */ }
  },
  onSeenElsewhere: (listener) => {
    const onStorage = (event: StorageEvent) => { if (event.key === machineKey(NOTICE_SEEN_KEY)) listener(); };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  },
  every: (run, ms) => {
    const timer = setInterval(run, ms);
    return () => clearInterval(timer);
  },
});
