'use client';

import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { CockpitBoard } from '@/components/cockpit/cockpit-board';
import { BOARD_VIEW, boardFocus } from '@/lib/board-project';
import { BoardProjectPicker, useRestoreBoardFocus } from './board-project-picker';
import { BoardActivityLine } from './board-activity-line';

// The former P13 view, kept as it was and loaded only when asked for
// (docs/BUNDLE-SIZE.md): the board is what `/general` shows now.
const GeneralPage = dynamic(() => import('./general-page').then((m) => m.GeneralPage), { ssr: false });

/**
 * `/general`: the General's cockpit, the same widget board as `/` with an
 * arrangement of its own (`STARTERS['/general']`, keyed by the path, so its
 * layout is stored apart from the home page's). `?p13=1` opens the former
 * P13 page instead, which no menu entry links to any more.
 *
 * `?focus=<slug>` points the whole board at one project (`lib/board-project.ts`);
 * the picker on top says which, or "All projects".
 */
export function GeneralCockpit() {
  const params = useSearchParams();
  const p13 = params?.get('p13') === '1';
  const focus = boardFocus(BOARD_VIEW, params);
  useRestoreBoardFocus(focus, !p13);
  if (p13) return <GeneralPage />;
  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-w-0 shrink-0 items-center">
        <BoardProjectPicker focus={focus} />
        <BoardActivityLine />
      </div>
      <CockpitBoard />
    </div>
  );
}
