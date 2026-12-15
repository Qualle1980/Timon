'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronDown, Plus } from 'lucide-react';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { focusHref, readBoardFocus, writeBoardFocus } from '@/lib/board-project';
import { machineScopedStorage } from '@/lib/machines/machine-storage';
import { openFreshGeneralChat } from '@/lib/fresh-general-chat';
import { sharedGet } from '@/lib/shared-read';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';

type Project = { slug: string; name?: string | null };

function boardStorage(): Storage | null {
  try { return typeof window === 'undefined' ? null : machineScopedStorage(window.localStorage); } catch { return null; }
}

/**
 * Brings the cockpit back to the project picked last: the menu entry links to
 * the bare view. Picking "All projects" forgets the pick, so the bare view
 * then stays as it is.
 */
export function useRestoreBoardFocus(focus: string | null, enabled: boolean): void {
  const router = useRouter();
  useEffect(() => {
    if (!enabled || focus) return;
    const last = readBoardFocus(boardStorage());
    if (last) router.replace(focusHref(last), { scroll: false });
  }, [enabled, focus, router]);
}

/**
 * The board's project, above both swipe panes so it is in sight on the phone
 * too. It has to read at a glance which project the board shows: the name in
 * large type, on an accent surface while one is chosen.
 */
export function BoardProjectPicker({ focus }: { focus: string | null }) {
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

  const pick = (slug: string | null) => {
    writeBoardFocus(boardStorage(), slug);
    router.replace(focusHref(slug), { scroll: false });
  };

  // An action, not a pick: forget the project (so it is not restored), go to the
  // bare view and open a blank General chat.
  const newProject = () => {
    writeBoardFocus(boardStorage(), null);
    if (focus) router.replace(focusHref(null), { scroll: false });
    void openFreshGeneralChat();
  };

  // A focus the list does not know (a removed project, a hand-typed address)
  // is still named, so the picker never claims another project.
  const unknown = focus !== null && !projects.some((p) => p.slug === focus);
  const label = t('cockpit.board.projectPicker');
  const current = focus === null
    ? t('cockpit.board.allProjects')
    : projects.find((p) => p.slug === focus)?.name || focus;

  return (
    <div className="relative z-10 flex shrink-0 items-center gap-2 px-2 pt-2 md:px-3 md:pt-3" data-board-project={focus ?? ''}>
      <span className="shrink-0 text-[11px] font-medium uppercase tracking-[0.1em] text-muted-foreground">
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
              focus ? 'bg-primary/15 hover:bg-primary/20' : 'bg-foreground/[0.06] hover:bg-foreground/[0.09]',
            )}
          >
            <span className="truncate">{current}</span>
            <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          </button>
        </DropdownMenuTrigger>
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
            <DropdownMenuRadioGroup value={focus ?? ''} onValueChange={(slug) => pick(slug || null)}>
              <DropdownMenuRadioItem value="" className="py-2.5">{t('cockpit.board.allProjects')}</DropdownMenuRadioItem>
              {unknown && <DropdownMenuRadioItem value={focus} className="py-2.5">{focus}</DropdownMenuRadioItem>}
              {projects.map((p) => (
                <DropdownMenuRadioItem key={p.slug} value={p.slug} className="py-2.5">
                  <span className="truncate">{p.name || p.slug}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
