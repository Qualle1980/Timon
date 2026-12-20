'use client';

/**
 * The agent needs the person in its browser (`browser_handoff`), as a card in the conversation.
 * "Open browser" shows the built-in browser over the page they are on, at the right page; "Done"
 * closes it and the agent goes on here. Closing the window alone leaves the card as it is.
 */

import { useState, type ReactElement } from 'react';
import { Check, Clock, Globe, Loader2, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { closeAgentBrowser, showAgentBrowser } from '@/components/native-browser-opener';
import { finishBrowserHandoff, openBrowserHandoff, type BrowserHandoffView } from '@/lib/browser-handoffs';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export function BrowserHandoffCard({ handoff, highlighted = false }: { handoff: BrowserHandoffView; highlighted?: boolean }): ReactElement {
  // The answer given here: the events catch up a moment later.
  const [fresh, setFresh] = useState<BrowserHandoffView | null>(null);
  const [busy, setBusy] = useState<'open' | 'done' | null>(null);
  const shown = fresh && fresh.id === handoff.id && handoff.status === 'pending' ? fresh : handoff;
  const waiting = shown.status === 'pending';

  const run = async (verb: 'open' | 'done'): Promise<void> => {
    if (busy) return;
    setBusy(verb);
    try {
      if (verb === 'open') {
        await openBrowserHandoff(shown);
        if (!showAgentBrowser(shown.agent, shown.missionId)) toast.error(t('browserHandoff.noWindow'));
      } else {
        const answered = await finishBrowserHandoff(shown);
        closeAgentBrowser(shown.agent);
        if (answered) setFresh(answered);
      }
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const StateIcon = shown.status === 'done' ? Check : shown.status === 'expired' ? Clock : X;
  return (
    <div
      className={cn(
        'flex flex-col gap-2 rounded-xl rounded-tl-sm border bg-card px-3.5 py-3 text-[13px] shadow-elev-1 transition-[border-color,box-shadow] duration-200 dark:bg-surface-2',
        waiting ? 'border-[hsl(var(--warning)/0.5)]' : shown.status === 'done' ? 'border-[hsl(var(--success)/0.5)]' : 'border-border',
        highlighted && 'ring-2 ring-[hsl(var(--warning))] shadow-[0_0_28px_hsl(var(--warning)/0.55)]',
      )}
      data-browser-handoff={shown.status}
    >
      <div className="flex min-w-0 items-center gap-2 font-medium [overflow-wrap:anywhere]">
        <Globe className="size-3.5 shrink-0 text-[hsl(var(--warning))]" aria-hidden />
        <span>{t('browserHandoff.title', { agent: shown.agent })}</span>
      </div>
      <p className="text-foreground/90 [overflow-wrap:anywhere]">{shown.reason}</p>
      {shown.site && <p className="text-[11.5px] text-muted-foreground [overflow-wrap:anywhere]">{t('browserHandoff.site', { site: shown.site })}</p>}
      {waiting ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" className="h-7 gap-1.5" disabled={busy !== null} onClick={() => void run('open')} data-decision="open">
              {busy === 'open' ? <Loader2 className="size-3 animate-spin" /> : <Globe className="size-3" />}
              {t('browserHandoff.open')}
            </Button>
            <Button type="button" size="sm" variant="outline" className="h-7 gap-1.5" disabled={busy !== null} onClick={() => void run('done')} data-decision="done">
              {busy === 'done' ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
              {t('browserHandoff.done')}
            </Button>
          </div>
          <p className="text-[11px] text-muted-foreground">{t(`browserHandoff.hint.${shown.kind}`)}</p>
        </>
      ) : (
        <span
          className={cn(
            'flex w-fit items-center gap-1 rounded px-2 py-0.5 text-[11px]',
            shown.status === 'done' ? 'bg-[hsl(var(--success)/0.08)] text-[hsl(var(--success))]' : 'bg-muted text-muted-foreground',
          )}
        >
          <StateIcon className="size-3" />
          {t(`browserHandoff.state.${shown.status}`)}
        </span>
      )}
    </div>
  );
}
