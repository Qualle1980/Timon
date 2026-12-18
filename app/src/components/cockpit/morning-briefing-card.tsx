'use client';

/**
 * One big morning briefing card: shown only at the first app start of a day
 * when today's archive row is still unseen. Replaces the small end-of-workday
 * MorningReport. Read aloud via speechSynthesis; "should be deleted" can move
 * leftovers to the Recycle Bin through /api/ui/own-scratch-leftovers/trash.
 */
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Button } from '@/components/ui/button';
import {
  MORNING_SECTION_KEYS,
  toDeleteItems,
  trashPathsOf,
  type ArchiveBriefing,
  type BriefingStructuredItem,
} from '@/lib/briefing';
import { sectionLabel, sectionLines, type BriefingLine } from '@/lib/briefing-lines';
import { briefingSpokenSummary } from '@/lib/briefing-spoken';
import { clearBriefingSpeechPrefetch, prefetchBriefingSpeech, speakBriefing, speechSupported, type SpeechHandle } from '@/lib/briefing-speech';
import { getLocale, t } from '@/lib/i18n';

const BOX_CLASS = 'fixed inset-4 z-40 mx-auto flex max-h-[calc(100dvh-2rem)] max-w-3xl flex-col rounded-2xl border border-primary/60 bg-card p-5 shadow-lg sm:inset-x-auto sm:right-6 sm:top-6 sm:bottom-6';

type UnseenReply = { enabled: boolean; briefing: ArchiveBriefing | null };

function DeleteRow({
  item,
  selected,
  onToggle,
}: {
  item: Extract<BriefingStructuredItem, { type: 'workday_to_delete' }>;
  selected: boolean;
  onToggle: () => void;
}): ReactElement {
  const name = item.labelDe || item.name;
  const reason = item.reasonDe || item.reason;
  return (
    <label className="flex cursor-pointer items-start gap-2 rounded-xl bg-card/80 px-3 py-2">
      <input
        type="checkbox"
        className="mt-1 size-4 accent-primary"
        checked={selected}
        onChange={onToggle}
        data-testid="briefing-delete-item"
      />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold">{name}</span>
        {reason ? <span className="block text-xs text-muted-foreground">{reason}</span> : null}
      </span>
    </label>
  );
}

function LineView({ line }: { line: BriefingLine }): ReactElement {
  const className = line.important
    ? 'mt-0.5 text-sm font-semibold text-foreground'
    : 'mt-0.5 text-sm text-muted-foreground';
  if (line.href) {
    return (
      <p className={className}>
        <Link href={line.href} className="text-primary underline-offset-2 hover:underline">
          {line.text}
        </Link>
      </p>
    );
  }
  return <p className={className}>{line.text}</p>;
}

export function MorningBriefingCard(): ReactElement | null {
  const [row, setRow] = useState<ArchiveBriefing | null>(null);
  const [busy, setBusy] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [trashError, setTrashError] = useState<string | null>(null);
  const speechRef = useRef<SpeechHandle | null>(null);
  const deleteItems = useMemo(() => (row ? toDeleteItems(row.briefing) : []), [row]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const paths = trashPathsOf(deleteItems);
    setSelected(new Set(paths.length > 0 ? paths : deleteItems.map((i) => i.name)));
  }, [deleteItems]);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/ui/briefing/unseen', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as UnseenReply;
      setRow(data.briefing);
    } catch {
      /* a failed read leaves the cockpit alone */
    }
  }, []);

  useEffect(() => {
    void load();
    return () => { speechRef.current?.stop(); };
  }, [load]);

  const sections = useMemo(() => {
    if (!row) return [];
    const byKey = new Map(row.briefing.sections.map((s) => [s.key, s]));
    return MORNING_SECTION_KEYS
      .filter((key) => key !== 'to_delete')
      .map((key) => {
        const section = byKey.get(key);
        if (!section) return null;
        return { key, section, lines: sectionLines(section) };
      })
      .filter((s): s is NonNullable<typeof s> => s !== null);
  }, [row]);

  // A short summary, not the whole card: the card itself stays as it is.
  const spoken = useMemo(
    () => (row ? briefingSpokenSummary(row.briefing.sections, deleteItems) : ''),
    [row, deleteItems],
  );

  // Warm the voice while the card is open so "Read aloud" starts almost at once.
  useEffect(() => {
    if (!spoken || !speechSupported()) return undefined;
    prefetchBriefingSpeech(spoken);
    return () => { clearBriefingSpeechPrefetch(); };
  }, [spoken]);

  async function markSeen(): Promise<void> {
    if (!row) return;
    setBusy(true);
    speechRef.current?.stop();
    setSpeaking(false);
    try {
      await fetch(`/api/ui/briefing/archive/${encodeURIComponent(row.id)}/seen`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      setRow(null);
    } finally {
      setBusy(false);
    }
  }

  async function removeFromList(): Promise<void> {
    if (!row) return;
    setBusy(true);
    speechRef.current?.stop();
    setSpeaking(false);
    try {
      await fetch(`/api/ui/briefing/archive/${encodeURIComponent(row.id)}/remove`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      await fetch(`/api/ui/briefing/archive/${encodeURIComponent(row.id)}/seen`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      setRow(null);
    } finally {
      setBusy(false);
    }
  }

  async function trashSelected(): Promise<void> {
    const paths = [...selected].filter((p) => p.includes('\\') || p.includes('/'));
    if (paths.length === 0) {
      setTrashError(t('cockpit.briefing.morning.trashNoPath'));
      return;
    }
    setBusy(true);
    setTrashError(null);
    try {
      const res = await fetch('/api/ui/own-scratch-leftovers/trash', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paths }),
      });
      if (!res.ok) {
        setTrashError(t('cockpit.briefing.morning.trashFailed'));
        return;
      }
      setSelected(new Set());
    } catch {
      setTrashError(t('cockpit.briefing.morning.trashFailed'));
    } finally {
      setBusy(false);
    }
  }

  function toggleSpeak(): void {
    if (speaking) {
      speechRef.current?.stop();
      setSpeaking(false);
      return;
    }
    if (!speechSupported()) return;
    const locale = getLocale();
    const lang = locale.toLowerCase().startsWith('de') ? 'de-DE' : locale;
    const handle = speakBriefing(spoken, lang);
    speechRef.current = handle;
    setSpeaking(true);
    const tick = window.setInterval(() => {
      if (!handle.speaking) {
        window.clearInterval(tick);
        setSpeaking(false);
      }
    }, 400);
  }

  if (!row) return null;

  return (
    <div className={BOX_CLASS} data-testid="morning-briefing-card" role="dialog" aria-labelledby="morning-briefing-title">
      <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="morning-briefing-title" className="text-lg font-semibold">
            {t('cockpit.briefing.morning.title')}
          </h2>
          <p className="text-sm text-muted-foreground">{t('cockpit.briefing.morning.day', { day: row.day })}</p>
        </div>
        <Link href="/briefings" className="text-sm text-primary underline-offset-2 hover:underline">
          {t('cockpit.briefing.morning.archiveLink')}
        </Link>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
        {sections.map(({ key, section, lines }) => (
          <section key={key} className="rounded-2xl bg-muted/40 px-4 py-3">
            <div className="mb-1 flex items-center gap-2">
              <h3 className="min-w-0 flex-1 text-sm font-medium">{sectionLabel(key)}</h3>
              <span className="text-xs tabular-nums text-muted-foreground">
                {section.ok ? String(section.count) : t('cockpit.briefing.notAvailable')}
              </span>
            </div>
            {lines.map((line, i) => <LineView key={i} line={line} />)}
          </section>
        ))}

        {deleteItems.length > 0 ? (
          <section className="rounded-2xl bg-destructive/10 px-4 py-3" data-testid="briefing-to-delete">
            <h3 className="mb-2 text-sm font-semibold">{t('cockpit.briefing.section.toDelete')}</h3>
            <div className="space-y-2">
              {deleteItems.map((item) => {
                const key = item.path || item.name;
                return (
                  <DeleteRow
                    key={key}
                    item={item}
                    selected={selected.has(key)}
                    onToggle={() => {
                      setSelected((prev) => {
                        const next = new Set(prev);
                        if (next.has(key)) next.delete(key);
                        else next.add(key);
                        return next;
                      });
                    }}
                  />
                );
              })}
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                disabled={busy || selected.size === 0}
                onClick={() => { void trashSelected(); }}
                data-testid="briefing-trash-ok"
              >
                {t('cockpit.briefing.morning.trashOk')}
              </Button>
            </div>
            {trashError ? <p className="mt-2 text-sm text-destructive" role="alert">{trashError}</p> : null}
          </section>
        ) : null}
      </div>

      <div className="mt-4 flex shrink-0 flex-wrap gap-2">
        {speechSupported() ? (
          <Button type="button" variant="secondary" size="sm" onClick={toggleSpeak} data-testid="briefing-speak">
            {speaking ? t('cockpit.briefing.morning.speakStop') : t('cockpit.briefing.morning.speak')}
          </Button>
        ) : null}
        <Button type="button" size="sm" disabled={busy} onClick={() => { void markSeen(); }} data-testid="briefing-seen">
          {t('cockpit.briefing.morning.seen')}
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => { void removeFromList(); }} data-testid="briefing-remove">
          {t('cockpit.briefing.morning.remove')}
        </Button>
      </div>
    </div>
  );
}
