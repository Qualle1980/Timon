'use client';

/**
 * Archive of daily briefings: every day newest first, including soft-removed
 * rows when "show removed" is on. Opens the full content of one briefing.
 */
import Link from 'next/link';
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { BriefingSpeakButton } from '@/components/cockpit/briefing-speak-button';
import { Button } from '@/components/ui/button';
import {
  MORNING_SECTION_KEYS,
  sectionCountText,
  type ArchiveBriefing,
  type ArchiveListItem,
} from '@/lib/briefing';
import { archiveSummaryText, sectionLabel, sectionLines } from '@/lib/briefing-lines';
import { t } from '@/lib/i18n';
import { formatDate, formatTime } from '@/lib/intl';

function BriefingDetail({ row }: { row: ArchiveBriefing }): ReactElement {
  const byKey = new Map(row.briefing.sections.map((s) => [s.key, s]));
  return (
    <div className="space-y-3" data-testid="briefing-archive-detail">
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 className="text-lg font-semibold">{t('cockpit.briefing.archive.detailTitle', { day: row.day })}</h2>
        <span className="text-sm text-muted-foreground">
          {formatDate(row.createdAt)} {formatTime(row.createdAt)}
        </span>
        {row.removedFromListAt != null ? (
          <span className="text-xs text-muted-foreground">{t('cockpit.briefing.archive.removedBadge')}</span>
        ) : null}
        <BriefingSpeakButton briefing={row.briefing} className="ml-auto" />
      </div>
      {MORNING_SECTION_KEYS.map((key) => {
        const section = byKey.get(key);
        if (!section) return null;
        const lines = sectionLines(section);
        return (
          <section key={key} className="rounded-2xl bg-muted/40 px-4 py-3">
            <div className="mb-1 flex items-center gap-2">
              <h3 className="min-w-0 flex-1 text-sm font-medium">{sectionLabel(key)}</h3>
              <span className="text-xs tabular-nums text-muted-foreground">
                {sectionCountText(section, t('cockpit.briefing.notAvailable'))}
              </span>
            </div>
            {lines.map((line, i) => (
              <p
                key={i}
                className={line.important ? 'mt-0.5 text-sm font-semibold' : 'mt-0.5 text-sm text-muted-foreground'}
              >
                {line.href ? (
                  <Link href={line.href} className="text-primary underline-offset-2 hover:underline">{line.text}</Link>
                ) : line.text}
              </p>
            ))}
          </section>
        );
      })}
    </div>
  );
}

export function BriefingsPage(): ReactElement {
  const [includeRemoved, setIncludeRemoved] = useState(false);
  const [items, setItems] = useState<ArchiveListItem[]>([]);
  const [selected, setSelected] = useState<ArchiveBriefing | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const qs = includeRemoved ? '?includeRemoved=1' : '';
      const res = await fetch(`/api/ui/briefing/archive${qs}`, { cache: 'no-store' });
      if (!res.ok) { setFailed(true); return; }
      const data = (await res.json()) as { items: ArchiveListItem[] };
      setItems(data.items ?? []);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [includeRemoved]);

  useEffect(() => { void loadList(); }, [loadList]);

  async function openOne(id: string): Promise<void> {
    try {
      const res = await fetch(`/api/ui/briefing/archive/${encodeURIComponent(id)}`, { cache: 'no-store' });
      if (!res.ok) { setFailed(true); return; }
      setSelected((await res.json()) as ArchiveBriefing);
    } catch {
      setFailed(true);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4" data-testid="briefings-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">{t('cockpit.briefing.archive.title')}</h1>
          <p className="text-sm text-muted-foreground">{t('cockpit.briefing.archive.lead')}</p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={includeRemoved}
            onChange={(ev) => setIncludeRemoved(ev.target.checked)}
            data-testid="briefing-show-removed"
          />
          {t('cockpit.briefing.archive.showRemoved')}
        </label>
      </div>

      {failed ? (
        <p className="text-sm text-destructive">{t('cockpit.briefing.archive.unreadable')}</p>
      ) : loading ? (
        <p className="text-sm text-muted-foreground">{t('cockpit.briefing.archive.loading')}</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('cockpit.briefing.archive.empty')}</p>
      ) : (
        <ul className="space-y-2">
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className="flex w-full flex-col rounded-2xl bg-muted/40 px-4 py-3 text-left transition-colors hover:bg-muted/70"
                onClick={() => { void openOne(item.id); }}
                data-testid="briefing-archive-item"
              >
                <span className="flex items-center gap-2">
                  <span className="font-medium">{item.day}</span>
                  {item.removedFromList ? (
                    <span className="text-xs text-muted-foreground">{t('cockpit.briefing.archive.removedBadge')}</span>
                  ) : null}
                  {!item.seen ? (
                    <span className="text-xs font-semibold text-primary">{t('cockpit.briefing.archive.unseenBadge')}</span>
                  ) : null}
                </span>
                <span className="text-xs text-muted-foreground">{archiveSummaryText(item.summary)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {selected ? (
        <div className="rounded-2xl border border-border/60 bg-card p-4">
          <div className="mb-3 flex justify-end">
            <Button type="button" variant="ghost" size="sm" onClick={() => setSelected(null)}>
              {t('cockpit.briefing.archive.close')}
            </Button>
          </div>
          <BriefingDetail row={selected} />
        </div>
      ) : null}
    </div>
  );
}
