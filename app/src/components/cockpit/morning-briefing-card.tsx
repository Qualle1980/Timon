'use client';

/**
 * The morning briefing, while today's archive row is still unseen: one line
 * under the cockpit's header, which leaves the board in sight, and the big card
 * once the person opens it. Replaces the small end-of-workday MorningReport. Read aloud via speechSynthesis; "should be deleted" can move
 * leftovers to the Recycle Bin through /api/ui/own-scratch-leftovers/trash.
 */
import { ChevronDown, Sunrise } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { Button } from '@/components/ui/button';
import { NightShiftRow, useNightItem } from './night-shift-row';
import {
  MORNING_SECTION_KEYS,
  TOP_SECTION_KEYS,
  sectionCountText,
  toDeleteItems,
  type ArchiveBriefing,
  type BriefingStructuredItem,
} from '@/lib/briefing';
import { hasUnread, sectionLabel, sectionLines, type BriefingLine } from '@/lib/briefing-lines';
import { briefingSpokenSummary } from '@/lib/briefing-spoken';
import { applyTrashResults, lostPaths, trashablePath, type TrashProblem } from '@/lib/briefing-trash';
import { t } from '@/lib/i18n';
import { useBriefingSpeech } from '@/lib/use-briefing-speech';

const BOX_CLASS = 'fixed inset-4 z-40 mx-auto flex max-h-[calc(100dvh-2rem)] max-w-3xl flex-col rounded-2xl border border-primary/60 bg-card p-5 shadow-lg sm:inset-x-auto sm:right-6 sm:top-6 sm:bottom-6';

type UnseenReply = { enabled: boolean; briefing: ArchiveBriefing | null };

function DeleteRow({
  item,
  path,
  selected,
  problem,
  onToggle,
}: {
  item: Extract<BriefingStructuredItem, { type: 'workday_to_delete' }>;
  /** The stored real path; null when the item has none, then it cannot be moved from here. */
  path: string | null;
  selected: boolean;
  problem: TrashProblem | undefined;
  onToggle: () => void;
}): ReactElement {
  const name = item.labelDe || item.name;
  const reason = item.reasonDe || item.reason;
  // Gone without a record in the Recycle Bin: there is nothing left to move, only to look for.
  const gone = problem?.kind === 'lost';
  return (
    <label
      className={`flex items-start gap-2 rounded-xl bg-card/80 px-3 py-2 ${path && !gone ? 'cursor-pointer' : 'opacity-80'}`}
      data-testid="briefing-delete-row"
    >
      <input
        type="checkbox"
        className="mt-1 size-4 accent-primary"
        checked={path !== null && !gone && selected}
        disabled={path === null || gone}
        onChange={onToggle}
        data-testid="briefing-delete-item"
      />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold">{name}</span>
        {reason ? <span className="block text-xs text-muted-foreground">{reason}</span> : null}
        {item.parksOn ? <span className="block text-xs text-muted-foreground">{t('cockpit.briefing.line.parksOn', { day: item.parksOn })}</span> : null}
        {path === null ? (
          <span className="block text-xs text-muted-foreground" data-testid="briefing-delete-nopath">
            {t('cockpit.briefing.morning.trashNoPath')}
          </span>
        ) : null}
        {problem ? (
          <span className={`block text-xs text-destructive ${gone ? 'font-semibold' : ''}`} role="alert" data-testid="briefing-delete-problem">
            {t(`cockpit.briefing.morning.trashRow.${problem.kind}`, { detail: problem.detail })}
            {gone && path ? <span className="block break-all font-normal">{path}</span> : null}
          </span>
        ) : null}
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
  // Folded on every opening: the briefing must not cover the board unasked.
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const night = useNightItem();
  // Shown in the fixed footer, so it is seen without scrolling the list.
  const [trashStatus, setTrashStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const allDeleteItems = useMemo(() => (row ? toDeleteItems(row.briefing) : []), [row]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [moved, setMoved] = useState<Set<string>>(() => new Set());
  const [problems, setProblems] = useState<Record<string, TrashProblem>>({});
  const deleteItems = useMemo(
    () => allDeleteItems.filter((i) => !moved.has(trashablePath(i) ?? '')),
    [allDeleteItems, moved],
  );

  // These are questions of the adviser ("might belong to you"), not a verdict:
  // nothing is ticked until the person ticks it.
  useEffect(() => {
    setSelected(new Set());
    setMoved(new Set());
    setProblems({});
  }, [allDeleteItems]);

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

  const speech = useBriefingSpeech(spoken);

  async function markSeen(): Promise<void> {
    if (!row) return;
    setBusy(true);
    speech.stop();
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
    speech.stop();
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
    const paths = [...selected];
    if (paths.length === 0) return;
    setBusy(true);
    setTrashStatus(null);
    try {
      const res = await fetch('/api/ui/own-scratch-leftovers/trash', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paths }),
      });
      if (!res.ok) {
        setTrashStatus({ kind: 'error', text: t('cockpit.briefing.morning.trashFailed') });
        return;
      }
      const outcome = applyTrashResults(paths, await res.json().catch(() => null));
      setMoved((prev) => new Set([...prev, ...outcome.moved]));
      setProblems((prev) => {
        const next = { ...prev };
        for (const p of paths) delete next[p];
        return { ...next, ...outcome.problems };
      });
      // What stayed keeps its tick for another try; what is gone has nothing left to try.
      const lost = lostPaths(outcome);
      setSelected((prev) => new Set([...prev].filter((p) => outcome.problems[p] && !lost.includes(p))));
      const failed = Object.keys(outcome.problems).length;
      if (lost.length > 0) {
        // Said before anything else, and never as "it stayed": it may be deleted for good.
        setTrashStatus({ kind: 'error', text: t('cockpit.briefing.morning.trashLost', { count: lost.length }) });
      } else if (failed === 0) {
        setTrashStatus({ kind: 'ok', text: t('cockpit.briefing.morning.trashDone', { count: outcome.moved.length }) });
      } else {
        setTrashStatus({
          kind: 'error',
          text: t('cockpit.briefing.morning.trashPartial', { moved: outcome.moved.length, failed }),
        });
      }
    } catch {
      setTrashStatus({ kind: 'error', text: t('cockpit.briefing.morning.trashFailed') });
    } finally {
      setBusy(false);
    }
  }

  const nightRow = night.item ? <NightShiftRow item={night.item} onDecided={night.next} onStale={night.reload} /> : null;

  if (!row) {
    // Without a briefing to carry it, only what still asks for an answer or warns stays on the board.
    if (!night.item || (!night.item.canDecide && night.item.changed.length === 0)) return null;
    return <div className="max-h-[60dvh] min-w-0 shrink-0 overflow-y-auto px-2 md:px-3">{nightRow}</div>;
  }

  if (!open) {
    return (
      <div className="flex min-w-0 shrink-0 flex-col items-start gap-1 px-2 md:px-3">
        <button
          type="button"
          aria-expanded={false}
          onClick={() => setOpen(true)}
          className="flex min-w-0 items-center gap-1.5 rounded-lg bg-primary/10 px-2.5 py-1 text-xs font-medium text-foreground outline-none hover:bg-primary/15 focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="morning-briefing-line"
        >
          <Sunrise className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">{t('cockpit.briefing.morning.open', { day: row.day })}</span>
          <ChevronDown className="size-3.5 shrink-0" aria-hidden />
        </button>
        {/* In sight without opening the briefing: a question or a warning of the night must not wait behind a click. */}
        {nightRow ? <div className="max-h-[40dvh] w-full max-w-3xl overflow-y-auto">{nightRow}</div> : null}
      </div>
    );
  }

  const renderSection = ({ key, section, lines }: (typeof sections)[number]): ReactElement => (
    <section key={key} className="rounded-2xl bg-muted/40 px-4 py-3">
      <div className="mb-1 flex items-center gap-2">
        <h3 className="min-w-0 flex-1 text-sm font-medium">{sectionLabel(key)}</h3>
        <span className="text-xs tabular-nums text-muted-foreground">
          {sectionCountText(section, t('cockpit.briefing.notAvailable'))}
        </span>
      </div>
      {lines.map((line, i) => <LineView key={i} line={line} />)}
    </section>
  );
  const topSections = sections.filter((s) => TOP_SECTION_KEYS.includes(s.key));
  const below = (
    <div className="space-y-3">
      {sections.filter((s) => !TOP_SECTION_KEYS.includes(s.key)).map(renderSection)}
      {deleteItems.length > 0 ? (
        <section className="rounded-2xl bg-destructive/10 px-4 py-3" data-testid="briefing-to-delete">
          <h3 className="mb-2 text-sm font-semibold">{t('cockpit.briefing.section.toDelete')}</h3>
          <div className="space-y-2">
            {deleteItems.map((item) => {
              const path = trashablePath(item);
              return (
                <DeleteRow
                  key={path ?? `name:${item.name}`}
                  item={item}
                  path={path}
                  selected={path !== null && selected.has(path)}
                  problem={path !== null ? problems[path] : undefined}
                  onToggle={() => {
                    if (path === null) return;
                    setSelected((prev) => {
                      const next = new Set(prev);
                      if (next.has(path)) next.delete(path);
                      else next.add(path);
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
        </section>
      ) : null}
    </div>
  );

  return (
    <div className={BOX_CLASS} data-testid="morning-briefing-card" role="dialog" aria-labelledby="morning-briefing-title">
      <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="morning-briefing-title" className="text-lg font-semibold">
            {t('cockpit.briefing.morning.title')}
          </h2>
          <p className="text-sm text-muted-foreground">{t('cockpit.briefing.morning.day', { day: row.day })}</p>
        </div>
        <div className="flex items-center gap-3">
          <Link href="/briefings" className="text-sm text-primary underline-offset-2 hover:underline">
            {t('cockpit.briefing.morning.archiveLink')}
          </Link>
          <Button type="button" variant="ghost" size="sm" autoFocus onClick={() => { speech.stop(); setOpen(false); }} data-testid="briefing-collapse">
            {t('cockpit.briefing.morning.collapse')}
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
        {topSections.map(renderSection)}
        {nightRow}
        {topSections.length === 0 ? below : (
          <details className="space-y-3" data-testid="briefing-more" open={hasUnread(sections.filter((s) => !TOP_SECTION_KEYS.includes(s.key)).map((s) => s.section))}>
            <summary className="cursor-pointer text-sm font-medium text-muted-foreground">{t('cockpit.briefing.morning.more')}</summary>
            {below}
          </details>
        )}
      </div>

      {trashStatus ? (
        <p
          className={`mt-3 shrink-0 rounded-xl px-3 py-2 text-sm ${trashStatus.kind === 'ok' ? 'bg-primary/10 text-foreground' : 'bg-destructive/10 text-destructive'}`}
          role={trashStatus.kind === 'ok' ? 'status' : 'alert'}
          data-testid="briefing-trash-status"
        >
          {trashStatus.text}
        </p>
      ) : null}

      <div className="mt-4 flex shrink-0 flex-wrap gap-2">
        {speech.supported ? (
          <Button type="button" variant="secondary" size="sm" onClick={speech.toggle} data-testid="briefing-speak">
            {speech.loading ? t('chatPage.readAloudLoading') : speech.speaking ? t('cockpit.briefing.morning.speakStop') : t('cockpit.briefing.morning.speak')}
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
