'use client';

/**
 * The top bar's assistant button, in the `topbar.item` slot, so on every page.
 * Nothing until the daemon says a program is configured. The same component
 * opens it once when the window starts (`lib/terminal-assistant.ts`).
 */

import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { usePathname } from 'next/navigation';
import { Bot } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { activateIslandTab, openInIsland, readIslandBus, setIslandTabParams, useIslandBus } from '@/lib/island-bus';
import { t } from '@/lib/i18n';
import { autoOpenStep, showAssistant } from '@/lib/terminal-assistant';
import { queueTerminalInsert } from '@/lib/terminal-insert';
import { createAssistantSession, fetchTerminalStatus, type TerminalAssistant } from '@/lib/terminal-web';

const AUTO_OPENED_KEY = 'timon:assistant-auto-opened';
/**
 * The workspace announces itself before the popups kept on every page are read:
 * opening earlier would miss an assistant that is about to appear.
 */
const SETTLE_MS = 1_500;

/** Each page mounts its own top bar: the last answer spares a flicker. */
let known: TerminalAssistant | null = null;

function show(activate: boolean): Promise<string | null> {
  return showAssistant({
    start: createAssistantSession,
    tabs: () => readIslandBus().tabs,
    retarget: setIslandTabParams,
    activate: activateIslandTab,
    show: (content) => openInIsland(content, { edge: 'float', pinned: true }),
  }, activate);
}

export function AssistantButton(): ReactElement | null {
  const [assistant, setAssistant] = useState(known);
  const bus = useIslandBus();
  const path = usePathname() ?? '';

  useEffect(() => {
    const abort = new AbortController();
    void fetchTerminalStatus(abort.signal).then((status) => {
      known = status.enabled ? status.assistant ?? null : null;
      setAssistant(known);
    }).catch(() => { /* no button rather than a broken one */ });
    return () => abort.abort();
  }, []);

  const report = useCallback((err: unknown) => {
    toast.error(t('terminal.assistant.openFailed', { name: known?.name ?? '', error: (err as Error).message }));
  }, []);

  useEffect(() => {
    const done = window.sessionStorage.getItem(AUTO_OPENED_KEY) !== null;
    if (autoOpenStep({ assistant, done, present: bus.present, narrow: bus.narrow, path }) !== 'open') return;
    // Every change of the tabs restarts the wait: they are still arriving.
    const timer = setTimeout(() => {
      window.sessionStorage.setItem(AUTO_OPENED_KEY, '1');
      // No focus request: the keyboard stays where the user is typing.
      void show(false).catch(report);
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [assistant, bus.present, bus.narrow, bus.tabs, path, report]);

  if (!assistant) return null;

  const open = () => {
    if (!readIslandBus().present) {
      toast.error(t('terminal.assistant.noRoom', { name: assistant.name }));
      return;
    }
    // A click is the last word: nothing opens by itself after it.
    window.sessionStorage.setItem(AUTO_OPENED_KEY, '1');
    // An empty insert types nothing and hands the keyboard to the terminal.
    void show(true).then((sessionId) => { if (sessionId) queueTerminalInsert(sessionId, ''); }).catch(report);
  };

  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={assistant.name}
      title={assistant.name}
      onClick={open}
      className="relative z-10 shrink-0 text-muted-foreground hover:text-foreground max-md:size-11"
    >
      <Bot className="size-4" />
    </Button>
  );
}
