'use client';

/**
 * "Briefing": the day's briefing the daemon makes at the first start of the day
 * (`daily-briefing.ts`). One block per source with its count and a few lines;
 * a source the daemon could not read says so instead of reading as nothing.
 * "Refresh" makes a new one at once. The card only reads; what waits on the
 * person is the live "Needs you" inbox's, not the briefing's.
 */

import { useChatRail } from '@/components/chat/chat-rails';
import { Tile } from '@/components/tile';
import type { WidgetProps } from '@/components/widget-host/widget-props';
import { boardFilter, useBoardScope } from '@/lib/board-project';
import { t } from '@/lib/i18n';
import { missionStatusLabel } from '@/lib/mission-status-label';
import { sseOn } from '@/lib/sse-stream';
import { useCallback, useEffect, useState } from 'react';

type SectionKey = 'approvals' | 'blocked' | 'missions' | 'projects' | 'upstream' | 'vault';

type StructuredItem =
  | { type: 'mission_status'; count: number; status: string }
  | { type: 'mission_ended'; status: string; name: string }
  | { type: 'project_activity'; slug: string; commits: string; subject: string }
  | { type: 'approval'; name: string }
  | { type: 'blocked_task'; title: string; reason?: string }
  | { type: 'upstream_release'; repo: string; tag: string; date: string }
  | { type: 'vault_note'; title: string; path: string };

type Section = {
  key: SectionKey;
  ok: boolean;
  count: number;
  items: string[];
  structuredItems?: StructuredItem[];
  error?: string;
};

type Briefing = { day: string; createdAt: number; since: number; sections: Section[] };

export type Reply = { enabled: boolean; briefing: Briefing | null };

/**
 * The sections shown. The daemon still writes `approvals` and `blocked`, but
 * as a morning snapshot they contradicted the live "Needs you" inbox (the
 * briefing said 3 while nothing waited any more): what waits is read there,
 * live, and the briefing keeps what happened.
 */
const SECTION_KEYS: readonly SectionKey[] = ['missions', 'projects', 'upstream', 'vault'];

function sectionLabel(key: SectionKey): string {
  switch (key) {
    case 'approvals': return t('cockpit.briefing.section.approvals');
    case 'blocked': return t('cockpit.briefing.section.blocked');
    case 'missions': return t('cockpit.briefing.section.missions');
    case 'projects': return t('cockpit.briefing.section.projects');
    case 'upstream': return t('cockpit.briefing.section.upstream');
    case 'vault': return t('cockpit.briefing.section.vault');
  }
}

/** Prefer structured fields through `t()`; fall back to the English prose when absent. */
function sectionLines(section: Section): string[] {
  if (section.structuredItems && section.structuredItems.length > 0) {
    return section.structuredItems.map((item) => {
      switch (item.type) {
        case 'mission_status':
          return t('cockpit.briefing.line.missionStatus', { count: item.count, status: missionStatusLabel(item.status) });
        case 'mission_ended':
          return t('cockpit.briefing.line.missionEnded', { status: missionStatusLabel(item.status), name: item.name });
        case 'project_activity':
          return t('cockpit.briefing.line.projectActivity', {
            slug: item.slug, commits: item.commits, subject: item.subject,
          });
        case 'approval':
          return t('cockpit.briefing.line.approval', { name: item.name });
        case 'blocked_task':
          return item.reason
            ? t('cockpit.briefing.line.blockedTask', { title: item.title, reason: item.reason })
            : t('cockpit.briefing.line.blockedTaskNoReason', { title: item.title });
        case 'upstream_release':
          return t('cockpit.briefing.line.upstreamRelease', {
            repo: item.repo, tag: item.tag, date: item.date,
          });
        case 'vault_note':
          return t('cockpit.briefing.line.vaultNote', { title: item.title, path: item.path });
      }
    });
  }
  return section.items;
}

/** What the tile says in place of the sections; null when the sections are shown. */
export function briefingNotice(reply: Reply | null, failed: boolean, fresh: boolean): 'newProject' | 'unreadable' | 'loading' | 'none' | 'off' | null {
  // "New project": no project exists yet, so nothing of the others' briefing belongs here.
  if (fresh) return 'newProject';
  if (reply?.briefing) return null;
  if (failed && !reply) return 'unreadable';
  // The first answer is still on its way: neither "off" nor "none" is known yet.
  if (reply === null) return 'loading';
  return reply.enabled === false ? 'off' : 'none';
}

export function BriefingWidget({ handle, className }: WidgetProps) {
  const fresh = boardFilter(useChatRail()?.slug ?? null, useBoardScope()).kind === 'fresh';
  const [reply, setReply] = useState<Reply | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const read = useCallback(async () => {
    try {
      const res = await fetch('/api/ui/briefing', { cache: 'no-store' });
      if (!res.ok) { setFailed(true); return; }
      setReply((await res.json()) as Reply);
      setFailed(false);
    } catch { setFailed(true); }
  }, []);

  useEffect(() => {
    void read();
    // The daemon raises a notification with each new briefing: read again then.
    return sseOn('notifications_changed', () => { void read(); });
  }, [read]);

  async function refresh() {
    setBusy(true);
    try {
      const res = await fetch('/api/ui/briefing/run', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', cache: 'no-store',
      });
      if (res.ok) { setReply((await res.json()) as Reply); setFailed(false); } else setFailed(true);
    } catch { setFailed(true); } finally { setBusy(false); }
  }

  const notice = briefingNotice(reply, failed, fresh);
  const briefing = fresh ? null : reply?.briefing ?? null;
  const byKey = new Map((briefing?.sections ?? []).map((s) => [s.key, s]));
  const refreshButton = (
    <button
      type="button"
      onClick={() => { void refresh(); }}
      disabled={busy}
      className="pointer-events-auto rounded-md px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-card/80 hover:text-foreground disabled:opacity-50"
    >
      {busy ? t('cockpit.briefing.refreshing') : t('cockpit.briefing.refresh')}
    </button>
  );

  return (
    <Tile
      title={t('cockpit.briefing.title')}
      subtitle={briefing?.day ?? null}
      actions={<span className="flex items-center gap-1">{refreshButton}{handle}</span>}
      className={className}
      bodyClassName="p-3"
    >
      {notice === 'unreadable' ? (
        <p className="px-1 py-3 text-center text-[11px] text-destructive">{t('cockpit.briefing.unreadable')}</p>
      ) : notice !== null || !briefing ? (
        <p className="px-1 py-3 text-center text-[11px] text-muted-foreground">
          {notice === 'newProject' ? t('cockpit.briefing.newProject')
            : notice === 'loading' ? t('cockpit.briefing.loading')
              : notice === 'off' ? t('cockpit.briefing.off') : t('cockpit.briefing.none')}
        </p>
      ) : (
        <ul className="pointer-events-auto flex flex-1 flex-col gap-2 overflow-y-auto pr-1 scrollbar-thin">
          {SECTION_KEYS.map((key) => {
            const section = byKey.get(key);
            if (!section) return null;
            return (
              <li key={key} className="rounded-xl bg-card/70 px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{sectionLabel(key)}</span>
                  <span className="flex-none text-[11px] tabular-nums text-muted-foreground">
                    {section.ok ? String(section.count) : t('cockpit.briefing.notAvailable')}
                  </span>
                </div>
                {sectionLines(section).map((item, i) => (
                  <p key={i} className="mt-0.5 truncate text-[11px] text-muted-foreground" title={item}>{item}</p>
                ))}
              </li>
            );
          })}
        </ul>
      )}
    </Tile>
  );
}
