'use client';

/**
 * The night shift's one result in the morning: title, two sentences, its files, yes and no. A yes
 * only notes an open item for the General; nothing is published from here.
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { Button } from '@/components/ui/button';
import { apiErrorMessage } from '@/lib/api-error';
import { t } from '@/lib/i18n';

export type NightItem = {
  id: string;
  kind: 'proposal' | 'video_idea' | 'video_question';
  mode: 'report' | 'on';
  state: 'done' | 'partial' | 'missing' | 'report';
  title: string;
  summary: string;
  /** The daemon's English, why it is not finished. */
  reason: string;
  canDecide: boolean;
  files: { index: number; name: string; media: 'video' | 'image' | 'text' | 'other' }[];
  /** Projects whose main line changed during the night. */
  changed: string[];
};

const STATE_KEY: Record<NightItem['state'], string> = {
  done: 'cockpit.nightShift.state.done',
  partial: 'cockpit.nightShift.state.partial',
  missing: 'cockpit.nightShift.state.missing',
  report: 'cockpit.nightShift.state.report',
};

const KIND_KEY: Record<NightItem['kind'], string> = {
  proposal: 'cockpit.nightShift.kind.proposal',
  video_idea: 'cockpit.nightShift.kind.video',
  video_question: 'cockpit.nightShift.kind.video',
};

export function useNightItem(): { item: NightItem | null; next: () => void; reload: () => void } {
  const [item, setItem] = useState<NightItem | null>(null);
  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/ui/night-shift', { cache: 'no-store' });
      if (!res.ok) return;
      setItem(((await res.json()) as { item?: NightItem | null }).item ?? null);
    } catch {
      /* a failed read leaves the cockpit alone */
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // After an answer the line empties at once, then shows what waited behind it.
  return { item, next: () => { setItem(null); void load(); }, reload: () => { void load(); } };
}

export function NightShiftRow({ item, onDecided, onStale }: { item: NightItem; onDecided: () => void; onStale: () => void }): ReactElement {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function decide(decision: 'yes' | 'no'): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const label = t(item.kind === 'proposal' ? 'cockpit.nightShift.todoProposal' : 'cockpit.nightShift.todoVideo');
      const res = await fetch('/api/ui/night-shift/decide', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(decision === 'yes' ? { id: item.id, decision, label } : { id: item.id, decision }),
      });
      if (res.ok) {
        onDecided();
        return;
      }
      setError(apiErrorMessage(await res.json().catch(() => null), { status: res.status }));
      onStale();
    } catch {
      setError(t('cockpit.nightShift.failed'));
    } finally {
      setBusy(false);
    }
  }

  const fileUrl = (index: number): string => `/api/ui/night-shift/file/${encodeURIComponent(item.id)}/${index}`;
  return (
    <section className="rounded-2xl bg-primary/10 px-4 py-3" data-testid="night-shift-row">
      <div className="mb-1 flex flex-wrap items-baseline gap-x-2">
        <h3 className="min-w-0 flex-1 text-sm font-medium">{t(KIND_KEY[item.kind])}</h3>
        <span className="text-xs text-muted-foreground">{t(STATE_KEY[item.state])}</span>
      </div>
      {item.title ? <p className="text-sm font-semibold">{item.title}</p> : null}
      {item.summary ? <p className="whitespace-pre-line text-sm">{item.summary}</p> : null}
      {item.state !== 'done' && item.state !== 'report' && item.reason ? (
        <p className="text-xs text-muted-foreground">{item.reason}</p>
      ) : null}
      {item.changed.length > 0 ? (
        <p className="mt-1 text-xs font-semibold text-destructive" role="alert" data-testid="night-shift-changed">
          {t('cockpit.nightShift.changed', { projects: item.changed.join(', ') })}
        </p>
      ) : null}
      {item.files.map((file) => (
        <div key={file.index} className="mt-2">
          {file.media === 'video' ? (
            <video src={fileUrl(file.index)} controls preload="metadata" className="max-h-80 max-w-full rounded-lg" />
          ) : (
            <a href={fileUrl(file.index)} target="_blank" rel="noreferrer" className="text-sm text-primary underline-offset-2 hover:underline">
              {file.name}
            </a>
          )}
        </div>
      ))}
      {item.canDecide ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button type="button" size="sm" disabled={busy} onClick={() => { void decide('yes'); }} data-testid="night-shift-yes">
            {t('cockpit.nightShift.yes')}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { void decide('no'); }} data-testid="night-shift-no">
            {t('cockpit.nightShift.no')}
          </Button>
        </div>
      ) : null}
      {error ? <p className="mt-2 text-xs text-destructive" role="alert">{error}</p> : null}
    </section>
  );
}
