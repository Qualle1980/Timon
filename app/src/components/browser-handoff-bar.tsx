'use client';

/** Over the page, while the person is in the browser for an agent: what it asked, and "Done". */

import { useEffect, useState, type ReactElement } from 'react';
import { Check, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { closeAgentBrowser } from '@/components/native-browser-opener';
import { currentBrowserHandoff, finishBrowserHandoff, onBrowserHandoffChanged, type BrowserHandoffView } from '@/lib/browser-handoffs';
import { t } from '@/lib/i18n';

const REFRESH_MS = 30_000;

export function BrowserHandoffBar({ agent, mission, visible, onError }: {
  agent: string;
  mission: string | null;
  visible: boolean;
  onError: (message: string) => void;
}): ReactElement | null {
  const [handoff, setHandoff] = useState<BrowserHandoffView | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setHandoff(null);
    if (!mission || !visible) return;
    let controller = new AbortController();
    const read = () => {
      controller.abort();
      const current = controller = new AbortController();
      // Not read: keep what is shown. The card in the chat has the same button.
      currentBrowserHandoff(mission, current.signal).then((value) => { if (!current.signal.aborted) setHandoff(value); }).catch(() => {});
    };
    read();
    const off = onBrowserHandoffChanged(mission, read);
    // It may end elsewhere: in another window, or by the daemon's own limit.
    const timer = setInterval(read, REFRESH_MS);
    return () => { off(); clearInterval(timer); controller.abort(); };
  }, [mission, visible]);

  if (!handoff) return null;
  const done = async () => {
    setBusy(true);
    try {
      await finishBrowserHandoff(handoff);
      closeAgentBrowser(agent);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-browser-chrome="handoff" className="flex min-h-10 shrink-0 items-center gap-2 bg-muted px-2.5 py-1.5 text-xs">
      <span className="min-w-0 flex-1">
        <span className="block font-medium [overflow-wrap:anywhere]">{handoff.reason}</span>
        <span className="block text-muted-foreground">{t('browserHandoff.bar')}</span>
      </span>
      <Button type="button" size="sm" className="h-7 shrink-0 gap-1.5" disabled={busy} onClick={() => void done()} data-decision="done">
        {busy ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
        {t('browserHandoff.done')}
      </Button>
    </div>
  );
}
