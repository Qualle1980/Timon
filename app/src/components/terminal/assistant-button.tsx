'use client';

/**
 * The top bar's assistant button, in the `topbar.item` slot, so on every page.
 * Nothing until the daemon says a program is configured. The same component
 * opens it once when the window starts (`lib/terminal-assistant.ts`).
 */

import { useCallback, useEffect, useState, useSyncExternalStore, type ReactElement } from 'react';
import { usePathname } from 'next/navigation';
import { Bot } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { activateIslandTab, openInIsland, readIslandBus, setIslandTabParams, useIslandBus } from '@/lib/island-bus';
import { t } from '@/lib/i18n';
import { machineSessionStorage } from '@/lib/machines/machine-storage';
import { assistantWatch, isNewNotice } from '@/lib/assistant-watch';
import { autoOpenStep, showAssistant } from '@/lib/terminal-assistant';
import { queueTerminalInsert } from '@/lib/terminal-insert';
import { createAssistantSession } from '@/lib/terminal-web';
import { cn } from '@/lib/utils';

const AUTO_OPENED_KEY = 'timon:assistant-auto-opened';
/**
 * The workspace announces itself before the popups kept on every page are read:
 * opening earlier would miss an assistant that is about to appear.
 */
const SETTLE_MS = 1_500;

/** Read out once, not again by the top bar of every next page. */
let announcedId: string | null = null;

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
  const { assistant, seenId } = useSyncExternalStore(assistantWatch.subscribe, assistantWatch.snapshot, assistantWatch.serverSnapshot);
  const bus = useIslandBus();
  const path = usePathname() ?? '';
  const autoOpen = assistant?.autoOpen ?? false;
  const notice = assistant && isNewNotice(assistant.notice, seenId) ? assistant.notice : null;
  const [announcement, setAnnouncement] = useState('');

  // Written after the live region exists, or a screen reader stays silent.
  useEffect(() => {
    if (!notice || announcedId === notice.id) return;
    announcedId = notice.id;
    setAnnouncement(t('terminal.assistant.notice', { name: assistant?.name ?? '', text: notice.text }));
  }, [notice, assistant?.name]);

  const report = useCallback((err: unknown) => {
    const name = assistantWatch.snapshot().assistant?.name ?? '';
    toast.error(t('terminal.assistant.openFailed', { name, error: (err as Error).message }));
  }, []);

  useEffect(() => {
    const memory = machineSessionStorage();
    // Without a memory every page would open it again: then only the button does.
    const done = !memory || memory.getItem(AUTO_OPENED_KEY) !== null;
    if (autoOpenStep({ assistant: assistantWatch.snapshot().assistant, done, present: bus.present, narrow: bus.narrow, path }) !== 'open') return;
    // Every change of the tabs restarts the wait: they are still arriving.
    const timer = setTimeout(() => {
      machineSessionStorage()?.setItem(AUTO_OPENED_KEY, '1');
      // No focus request: the keyboard stays where the user is typing.
      void show(false).catch(report);
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [autoOpen, bus.present, bus.narrow, bus.tabs, path, report]);

  if (!assistant) return null;

  const open = () => {
    if (!readIslandBus().present) {
      toast.error(t('terminal.assistant.noRoom', { name: assistant.name }));
      return;
    }
    if (assistant.notice) assistantWatch.markSeen(assistant.notice.id);
    // A click is the last word: nothing opens by itself after it.
    machineSessionStorage()?.setItem(AUTO_OPENED_KEY, '1');
    // An empty insert types nothing and hands the keyboard to the terminal.
    void show(true).then((sessionId) => { if (sessionId) queueTerminalInsert(sessionId, ''); }).catch(report);
  };

  const label = notice ? t('terminal.assistant.notice', { name: assistant.name, text: notice.text }) : assistant.name;
  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        aria-label={label}
        title={label}
        onClick={open}
        className={cn(
          'relative z-10 shrink-0 text-muted-foreground hover:text-foreground max-md:size-11',
          notice && 'gap-1.5 text-warning hover:text-warning motion-safe:animate-pulse md:w-auto md:px-2',
        )}
      >
        <Bot className="size-4 shrink-0" />
        {notice && (
          <>
            <span className="hidden max-w-48 truncate text-xs font-medium md:inline">{notice.text}</span>
            <span aria-hidden className="absolute right-2 top-2 size-2 rounded-full bg-warning md:hidden" />
          </>
        )}
      </Button>
      <span role="status" aria-live="polite" className="sr-only">{announcement}</span>
    </>
  );
}
