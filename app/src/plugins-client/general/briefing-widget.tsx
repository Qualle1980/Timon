'use client';

/**
 * "Briefing": the day's briefing the daemon makes at the first start of the day
 * (`daily-briefing.ts`). One block per source with its count and a few lines;
 * a source the daemon could not read says so instead of reading as nothing.
 * "Refresh" makes a new one at once. The card only reads; what waits on the
 * person is the live "Needs you" inbox's, not the briefing's.
 */

import { BriefingSpeakButton } from '@/components/cockpit/briefing-speak-button';
import { useChatRail } from '@/components/chat/chat-rails';
import { Tile } from '@/components/tile';
import type { WidgetProps } from '@/components/widget-host/widget-props';
import { boardFilter, useBoardScope } from '@/lib/board-project';
import { t } from '@/lib/i18n';
import { sectionCountText, type BriefingStructuredItem } from '@/lib/briefing';
import { structuredLine } from '@/lib/briefing-lines';
import { healthCheckLine, healthSummaryLine } from '@/lib/health';
import { missionStatusLabel } from '@/lib/mission-status-label';
import { sseOn } from '@/lib/sse-stream';
import { useCallback, useEffect, useState } from 'react';

type SectionKey = 'health' | 'approvals' | 'blocked' | 'missions' | 'projects' | 'upstream' | 'vault' | 'continue' | 'unsaved' | 'news' | 'jobs' | 'mail' | 'films';

type StructuredItem =
  | Extract<BriefingStructuredItem, { type: 'health_summary' | 'health_check' | 'mail_account' | 'mail_important' | 'mail_unrated' }>
  | { type: 'mission_status'; count: number; status: string }
  | { type: 'mission_ended'; status: string; name: string }
  | { type: 'project_activity'; slug: string; commits: string; subject: string }
  | { type: 'approval'; name: string }
  | { type: 'blocked_task'; title: string; reason?: string }
  | { type: 'upstream_release'; repo: string; tag: string; date: string }
  | { type: 'vault_note'; title: string; path: string }
  | { type: 'continue_project'; slug: string; finished: number; open: number; next?: string }
  | { type: 'unsaved_project'; slug: string; uncommitted: number; unpushed?: number; noRemote: boolean; unreadable?: boolean }
  | { type: 'news_proposal'; repo: string; tag: string; title: string; why: string; effort: 'small' | 'medium' | 'large'; url: string }
  | { type: 'job_match'; title: string; company: string; remote: 'full' | 'partial' | 'unknown'; score: number; fit: string }
  | { type: 'job_none'; reason: 'none' | 'pending' | 'unscored' };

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
const SECTION_KEYS: readonly SectionKey[] = ['health', 'continue', 'missions', 'projects', 'unsaved', 'upstream', 'news', 'jobs', 'mail', 'films', 'vault'];

function sectionLabel(key: SectionKey): string {
  switch (key) {
    case 'health': return t('cockpit.briefing.section.health');
    case 'approvals': return t('cockpit.briefing.section.approvals');
    case 'blocked': return t('cockpit.briefing.section.blocked');
    case 'missions': return t('cockpit.briefing.section.missions');
    case 'projects': return t('cockpit.briefing.section.projects');
    case 'upstream': return t('cockpit.briefing.section.upstream');
    case 'vault': return t('cockpit.briefing.section.vault');
    case 'continue': return t('cockpit.briefing.section.continue');
    case 'unsaved': return t('cockpit.briefing.section.unsaved');
    case 'news': return t('cockpit.briefing.section.news');
    case 'jobs': return t('cockpit.briefing.section.jobs');
    case 'mail': return t('cockpit.briefing.section.mail');
    case 'films': return t('cockpit.briefing.section.films');
  }
}

/** Prefer structured fields through `t()`; fall back to the English prose when absent. */
export function sectionLines(section: Section): string[] {
  if (section.structuredItems && section.structuredItems.length > 0) {
    return section.structuredItems.map((item) => {
      switch (item.type) {
        case 'health_summary':
          return healthSummaryLine(item);
        case 'health_check':
          return healthCheckLine(item);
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
        case 'continue_project':
          return item.next
            ? t('cockpit.briefing.line.continueNext', { slug: item.slug, finished: item.finished, open: item.open, next: item.next })
            : t('cockpit.briefing.line.continueNoNext', { slug: item.slug, finished: item.finished, open: item.open });
        case 'unsaved_project':
          if (item.unreadable) return t('cockpit.briefing.line.unsavedUnreadable', { slug: item.slug });
          return item.noRemote
            ? t('cockpit.briefing.line.unsavedNoRemote', { slug: item.slug, files: item.uncommitted })
            : t('cockpit.briefing.line.unsavedWork', { slug: item.slug, files: item.uncommitted, commits: item.unpushed ?? 0 });
        case 'news_proposal':
          return t('cockpit.briefing.line.newsProposal', {
            title: item.title, repo: item.repo, tag: item.tag, effort: t(`cockpit.briefing.effort.${item.effort}`), why: item.why,
          });
        case 'job_match':
          return t('cockpit.briefing.line.jobMatch', { title: item.title, company: item.company || t('cockpit.briefing.line.jobNoFirm'), score: item.score, fit: item.fit });
        case 'job_none':
          return t(`cockpit.briefing.line.jobNone.${item.reason}`);
        case 'mail_account':
        case 'mail_important':
        case 'mail_unrated':
          return structuredLine(item).text;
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

type NewsItem = Extract<StructuredItem, { type: 'news_proposal' }>;

/** Only a release page on GitHub is ever linked; anything else (an old or hostile stored value) shows no link. */
export function safeReleaseUrl(url: string): string | null {
  return /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/releases\/[A-Za-z0-9._/-]*$/.test(url) ? url : null;
}

/** The sentence a person pastes to the General: nothing is started by this button. */
export function newsHandOverText(item: NewsItem): string {
  return t('cockpit.briefing.news.copyText', { repo: item.repo, tag: item.tag, title: item.title, why: item.why, url: item.url });
}

function NewsActions({ item }: { item: NewsItem }) {
  const [copied, setCopied] = useState(false);
  const url = safeReleaseUrl(item.url);
  return (
    <div className="mt-0.5 flex items-center gap-2 text-[11px]">
      {url ? (
        <a href={url} target="_blank" rel="noopener noreferrer" className="pointer-events-auto text-primary hover:underline">
          {t('cockpit.briefing.news.open')}
        </a>
      ) : null}
      <button
        type="button"
        className="pointer-events-auto text-muted-foreground transition-colors hover:text-foreground"
        onClick={() => {
          void navigator.clipboard?.writeText(newsHandOverText(item)).then(() => setCopied(true), () => setCopied(false));
        }}
      >
        {copied ? t('cockpit.briefing.news.copied') : t('cockpit.briefing.news.copy')}
      </button>
    </div>
  );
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
      actions={<span className="flex items-center gap-1">{briefing ? <BriefingSpeakButton briefing={briefing} className="pointer-events-auto h-6 px-2 text-[11px]" /> : null}{refreshButton}{handle}</span>}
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
                    {sectionCountText(section, t('cockpit.briefing.notAvailable'))}
                  </span>
                </div>
                {sectionLines(section).map((item, i) => (
                  <p key={i} className="mt-0.5 truncate text-[11px] text-muted-foreground" title={item}>{item}</p>
                ))}
                {key === 'news' ? (section.structuredItems ?? []).map((item, i) => (
                  item.type === 'news_proposal' ? <NewsActions key={i} item={item} /> : null
                )) : null}
              </li>
            );
          })}
        </ul>
      )}
    </Tile>
  );
}
