'use client';

import { useEffect, useState, type ChangeEvent } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronDown } from 'lucide-react';
import { focusHref, readBoardFocus, writeBoardFocus } from '@/lib/board-project';
import { machineScopedStorage } from '@/lib/machines/machine-storage';
import { boardPickerChoice, NEW_PROJECT_CHOICE, openFreshGeneralChat } from '@/lib/fresh-general-chat';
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

  const onChange = (e: ChangeEvent<HTMLSelectElement>) => {
    const choice = boardPickerChoice(e.target.value);
    if (choice.kind === 'new-project') {
      // An action, not a pick: forget the project (so it is not restored), go to the bare
      // view and open a blank General chat. The select stays on what the address says.
      writeBoardFocus(boardStorage(), null);
      if (focus) router.replace(focusHref(null), { scroll: false });
      void openFreshGeneralChat();
      return;
    }
    const slug = choice.slug;
    writeBoardFocus(boardStorage(), slug);
    router.replace(focusHref(slug), { scroll: false });
  };

  // A focus the list does not know (a removed project, a hand-typed address)
  // is still named, so the picker never claims another project.
  const unknown = focus !== null && !projects.some((p) => p.slug === focus);
  const label = t('cockpit.board.projectPicker');

  return (
    <div className="relative z-10 flex shrink-0 items-center gap-2 px-2 pt-2 md:px-3 md:pt-3" data-board-project={focus ?? ''}>
      <span className="shrink-0 text-[11px] font-medium uppercase tracking-[0.1em] text-muted-foreground">
        {t('cockpit.board.project')}
      </span>
      <div className="relative min-w-0">
        <select
          value={focus ?? ''}
          aria-label={label}
          title={label}
          onChange={onChange}
          className={cn(
            'h-10 w-full max-w-[24rem] cursor-pointer appearance-none truncate rounded-xl border border-transparent pl-3 pr-9 text-base font-semibold text-foreground outline-none transition-colors focus:border-primary/60',
            focus ? 'bg-primary/15 hover:bg-primary/20' : 'bg-foreground/[0.06] hover:bg-foreground/[0.09]',
          )}
        >
          <option value="">{t('cockpit.board.allProjects')}</option>
          {unknown && <option value={focus}>{focus}</option>}
          {projects.map((p) => <option key={p.slug} value={p.slug}>{p.name || p.slug}</option>)}
          <option value={NEW_PROJECT_CHOICE}>{t('cockpit.board.newProject')}</option>
        </select>
        <ChevronDown className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
      </div>
    </div>
  );
}
