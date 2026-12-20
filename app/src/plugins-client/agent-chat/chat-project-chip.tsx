'use client';

import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, Folder } from 'lucide-react';
import { toast } from 'sonner';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuLabel, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { announceProjectsChanged, PROJECTS_CHANGED_EVENT, useProjectMeta } from '@/hooks/use-project-meta';
import { useMarkChatSeen, useProjectNotices } from '@/hooks/use-project-notices';
import { apiErrorMessage } from '@/lib/api-error';
import { BOARD_FOCUS_SSE_EVENT } from '@/lib/board-project';
import { t } from '@/lib/i18n';
import { sseOn } from '@/lib/sse-stream';
import { cn } from '@/lib/utils';

/** The projects of one chat. Kept with the chat's id, so an answer for another chat is never shown. */
type Filed = { missionId: string; projects: string[] };

function projectsOf(body: unknown): string[] {
  const list = body && typeof body === 'object' ? (body as { projects?: unknown }).projects : null;
  return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : [];
}

/**
 * Which project the chat on screen belongs to, above its messages; a click files it under a
 * project or takes it out, without a turn of the General.
 *
 * A chat nobody has written in yet has no row to file: it names the project its first message
 * will file it under (`startProject`), or none, and never that of the chat shown before it.
 */
export function ChatProjectChip({ missionId, startProject }: { missionId: string | null; startProject: string | null }) {
  const meta = useProjectMeta();
  const [filed, setFiled] = useState<Filed | null>(null);
  const [busy, setBusy] = useState(false);

  const read = useCallback(async (id: string, alive: () => boolean) => {
    try {
      const r = await fetch(`/api/ui/missions/${encodeURIComponent(id)}/projects`, { cache: 'no-store' });
      if (!r.ok) return;
      const projects = projectsOf(await r.json());
      if (alive()) setFiled({ missionId: id, projects });
    } catch {
      // The next change or chat reads it again.
    }
  }, []);

  useEffect(() => {
    if (!missionId) return;
    let alive = true;
    const again = () => { void read(missionId, () => alive); };
    again();
    // The General filed this chat itself (the board follows), or another view changed it.
    const off = sseOn(BOARD_FOCUS_SSE_EVENT, again);
    window.addEventListener(PROJECTS_CHANGED_EVENT, again);
    return () => {
      alive = false;
      off();
      window.removeEventListener(PROJECTS_CHANGED_EVENT, again);
    };
  }, [missionId, read]);

  const known = missionId !== null && filed?.missionId === missionId;
  const projects = missionId === null ? (startProject ? [startProject] : []) : known ? filed.projects : [];
  // The chat on screen is looked at: what arrived in its projects is no longer new.
  useMarkChatSeen(missionId, projects, useProjectNotices());
  const nameOf = (slug: string) => meta.get(slug)?.name || slug;

  const change = async (project: string, linked: boolean) => {
    if (!missionId || busy) return;
    setBusy(true);
    try {
      const r = await fetch(`/api/ui/missions/${encodeURIComponent(missionId)}/projects`, {
        method: 'PUT',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project, linked }),
      });
      const body: unknown = await r.json().catch(() => null);
      if (!r.ok) {
        toast.error(t('missionRail.projectChangeFailed', { error: apiErrorMessage(body, { status: r.status }) }));
        return;
      }
      setFiled({ missionId, projects: projectsOf(body) });
      toast.success(t(linked ? 'missionRail.projectLinked' : 'missionRail.projectUnlinked', { project: nameOf(project) }));
      // The chat list reads its rows again on this event.
      announceProjectsChanged();
    } catch (err) {
      toast.error(t('missionRail.projectChangeFailed', { error: (err as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  // Nothing is claimed about a chat whose projects have not been read yet.
  if (missionId !== null && !known) return <div className="h-7 shrink-0" aria-hidden />;

  const label = projects.length
    ? `${nameOf(projects[0]!)}${projects.length > 1 ? ` +${projects.length - 1}` : ''}`
    : t('missionRail.noProject');
  const title = missionId === null && startProject
    ? t('missionRail.projectOfNewChat', { project: nameOf(startProject) })
    : projects.length > 1 ? projects.map(nameOf).join(', ') : t('missionRail.chatProject');
  const face = cn(
    'inline-flex h-6 min-w-0 max-w-[16rem] items-center gap-1.5 rounded-full px-2.5 text-[11.5px] font-medium',
    projects.length ? 'bg-primary/[0.12] text-foreground' : 'bg-foreground/[0.05] text-muted-foreground',
  );
  const inner = (
    <>
      <Folder className="size-3 shrink-0" aria-hidden />
      <span className="truncate">{label}</span>
    </>
  );
  // A project that was removed while the chat still names it stays in the list, to be taken away.
  const choices = [...new Set([...projects, ...meta.keys()])].sort((a, b) => nameOf(a).localeCompare(nameOf(b)));

  return (
    <div className="flex h-7 shrink-0 items-center justify-center px-2" data-chat-project={projects[0] ?? ''}>
      {missionId === null ? (
        <span className={face} title={title}>{inner}</span>
      ) : (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              disabled={busy}
              title={title}
              aria-label={`${t('missionRail.chatProject')}: ${projects.length ? projects.map(nameOf).join(', ') : label}`}
              className={cn(face, 'cursor-pointer outline-none transition-colors hover:bg-foreground/[0.1] focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60')}
            >
              {inner}
              <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="center"
            className="max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height))] max-w-[min(22rem,calc(100vw-1rem))] overflow-y-auto"
          >
            <DropdownMenuLabel className="text-[11px] font-medium text-muted-foreground">{t('missionRail.chatProject')}</DropdownMenuLabel>
            {choices.map((slug) => (
              <DropdownMenuCheckboxItem
                key={slug}
                data-chat-project-choice={slug}
                checked={projects.includes(slug)}
                onCheckedChange={(linked) => { void change(slug, linked === true); }}
              >
                <span className="truncate">{nameOf(slug)}</span>
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
