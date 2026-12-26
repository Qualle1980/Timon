'use client';

import { useSearchParams } from 'next/navigation';
import { useMobile } from '@/hooks/use-mobile';
import { BOARD_VIEW, boardFocus, boardIsNew } from '@/lib/board-project';
import { BoardProjectPicker, useRestoreBoardFocus } from './board-project-picker';
import { BoardActivityLine } from './board-activity-line';
import { BoardHealth } from './board-health';
import { BoardPictureOrders } from './board-picture-orders';
import { CockpitMoreButton } from './cockpit-more';
import { MorningBriefingCard } from './morning-briefing-card';
import { WorkdayEndControls } from './workday-end-panel';

/**
 * The line on top of the cockpit: which project the board shows, and what
 * runs right now. It was the head of the `/general` board; the General talks
 * on the cockpit now (the maintainer, 13/12/2026), so it moved here with it.
 * Outside the board, above both swipe panes, so the phone shows it on both. A phone gets the project,
 * the Feierabend control and the way to the second pane; the rest moves there (`CockpitMoreHead`).
 *
 * `?focus=<slug>` points the whole board at one project
 * (`lib/board-project.ts`); the bare cockpit returns to the last pick.
 * `?newproject=1` is the "New project" state (the project does not exist yet).
 * The state of Timon itself is one coloured dot with its list behind it.
 * The Feierabend control sits next to the project line when configured.
 * An unread morning briefing is one line here; the card opens over the board on a click.
 */
export function CockpitHeader() {
  const params = useSearchParams();
  const focus = boardFocus(BOARD_VIEW, params);
  const fresh = boardIsNew(params);
  useRestoreBoardFocus(focus, true, fresh);
  const phone = useMobile();
  if (phone) {
    return (
      <div className="relative flex min-w-0 shrink-0 items-center" data-cockpit-phone-head="">
        <BoardProjectPicker focus={focus} fresh={fresh} />
        <div className="pt-2"><WorkdayEndControls phone /></div>
        <CockpitMoreButton />
      </div>
    );
  }
  return (
    <>
      <div className="relative flex min-w-0 shrink-0 items-center">
        <BoardProjectPicker focus={focus} fresh={fresh} />
        <BoardActivityLine />
        <BoardHealth />
        <WorkdayEndControls />
      </div>
      <BoardPictureOrders />
      <MorningBriefingCard />
    </>
  );
}
