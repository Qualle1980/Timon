'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronDown, Plus } from 'lucide-react';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { boardRestoreHref, focusHref, newProjectHref, writeBoardFocus, writeBoardNewProject } from '@/lib/board-project';
import { ProjectNoticeDot } from '@/components/project-notice-dot';
import { useProjectNotices } from '@/hooks/use-project-notices';
import { mergedNotice } from '@/lib/project-notices';
import { machineScopedStorage } from '@/lib/machines/machine-storage';
import { openFreshGeneralChat, openProjectChat } from '@/lib/fresh-general-chat';
import { sharedGet } from '@/lib/shared-read';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';

/** The radio value while "New project" is the state: no item holds it, so "All projects" is not ticked. Not a valid slug. */
const NEW_ENTRY = '~new';

type Project = { slug: string; name?: string | null };

function boardStorage(): Storage | null {
  try { return typeof window === 'undefined' ? null : machineScopedStorage(window.localStorage); } catch { return null; }
}

/**
 * Brings the cockpit back to the project picked last, or to "New project" while
 * that is still the state: the menu entry links to the bare view. Picking "All
 * projects" forgets both, so the bare view then stays as it is. `fresh` is the
 * address already asking for "New project".
 */
export function useRestoreBoardFocus(focus: string | null, enabled: boolean, fresh = false): void {
  const router = useRouter();
  useEffect(() => {
    if (!enabled || focus || fresh) return;
    const back = boardRestoreHref(boardStorage());
    if (back) router.replace(back, { scroll: false });
  }, [enabled, focus, fresh, router]);
}

/**
 * The board's project, above both swipe panes so it is in sight on the phone
 * too. It has to read at a glance which project the board shows: the name in
 * large type, on an accent surface while one is chosen.
 */
export function BoardProjectPicker({ focus, fresh = false }: { focus: string | null; fresh?: boolean }) {
  const router = useRouter();
  const [projects, setProjects] = useState<Project[]>([]);

  // A focus the list does not hold yet (the main agent just created that project) reloads it.
  const known = focus === null || projects.some((p) => p.slug === focus);
  useEffect(() => {
    if (known && projects.length > 0) return;
    let alive = true;
    void (async () => {
      try {
        const r = await sharedGet('/api/ui/projects');
        const j = (await r.json()) as { projects?: Project[] };
        if (alive) setProjects(j.projects ?? []);
      } catch {
        // Only "All projects" and the focused one stay to pick from.
      }
    })();
    return () => { alive = false; };
  }, [known, projects.length]);

  // A project opens its last General chat (a blank one for it when it has none); "All projects"
  // only widens the board and leaves the chat as it is.
  const pick = (slug: string | null) => {
    if (slug) {
      openProjectChat(slug, boardStorage());
      return;
    }
    writeBoardFocus(boardStorage(), slug);
    router.replace(focusHref(slug), { scroll: false });
  };

  // "New project" is the board's state until the General has created the project: the name
  // says so at once and the project widgets show nothing of the others. It is not stored in
  // the database and carries no slug. A blank General chat opens beside it.
  const newProject = () => {
    writeBoardNewProject(boardStorage());
    router.replace(newProjectHref(), { scroll: false });
    void openFreshGeneralChat();
  };

  // Closed, the menu shows one dot for all the projects it hides; the one on the board has its own.
  const notices = useProjectNotices();
  const elsewhere = mergedNotice(notices, [focus]);

  // A focus the list does not know (a removed project, a hand-typed address)
  // is still named, so the picker never claims another project.
  const unknown = focus !== null && !projects.some((p) => p.slug === focus);
  const label = t('cockpit.board.projectPicker');
  const current = focus !== null
    ? projects.find((p) => p.slug === focus)?.name || focus
    : fresh ? t('cockpit.board.newProject') : t('cockpit.board.allProjects');

  return (
    <div className="relative z-10 flex shrink-0 items-center gap-2 px-2 pt-2 max-md:min-w-0 max-md:shrink md:px-3 md:pt-3" data-board-project={focus ?? ''} data-board-new={fresh ? '' : undefined}>
      <span className="shrink-0 text-[11px] font-medium uppercase max-md:hidden tracking-[0.1em] text-muted-foreground">
        {t('cockpit.board.project')}
      </span>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`${label}: ${current}`}
            title={label}
            className={cn(
              'flex h-10 min-w-0 max-w-[24rem] cursor-pointer items-center gap-2 rounded-xl border border-transparent px-3 text-base font-semibold text-foreground outline-none transition-colors focus-visible:border-primary/60',
              focus || fresh ? 'bg-primary/15 hover:bg-primary/20' : 'bg-foreground/[0.06] hover:bg-foreground/[0.09]',
            )}
          >
            <span className="truncate">{current}</span>
            {focus !== null && <ProjectNoticeDot notice={notices.get(focus)} />}
            <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          </button>
        </DropdownMenuTrigger>
        {elsewhere && (
          <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground" data-board-elsewhere="">
            <ProjectNoticeDot notice={elsewhere} />
            <span aria-hidden className="max-md:hidden">{t('missionRail.noticeElsewhere')}</span>
          </span>
        )}
        {/* Only the list scrolls: "New project" stays in sight above it, however many projects there are. */}
        <DropdownMenuContent
          align="start"
          className="flex max-h-[min(28rem,var(--radix-dropdown-menu-content-available-height))] min-w-[var(--radix-dropdown-menu-trigger-width)] max-w-[min(24rem,calc(100vw-1rem))] flex-col overflow-hidden"
        >
          <DropdownMenuItem
            data-board-new-project=""
            onSelect={newProject}
            className="mb-1 shrink-0 bg-foreground/[0.06] py-2.5 font-semibold"
          >
            <Plus aria-hidden />
            {t('cockpit.board.newProject')}
          </DropdownMenuItem>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" data-board-project-list="">
            <DropdownMenuRadioGroup value={focus ?? (fresh ? NEW_ENTRY : '')} onValueChange={(slug) => pick(slug || null)}>
              <DropdownMenuRadioItem value="" className="py-2.5">{t('cockpit.board.allProjects')}</DropdownMenuRadioItem>
              {unknown && <DropdownMenuRadioItem value={focus} className="py-2.5">{focus}</DropdownMenuRadioItem>}
              {projects.map((p) => (
                <DropdownMenuRadioItem key={p.slug} value={p.slug} className="py-2.5">
                  <span className="truncate">{p.name || p.slug}</span>
                  <ProjectNoticeDot notice={notices.get(p.slug)} className="ml-auto" />
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
