'use client';

import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { CockpitBoard } from '@/components/cockpit/cockpit-board';

// The former P13 view, kept as it was and loaded only when asked for
// (docs/BUNDLE-SIZE.md): the board is what `/general` shows now.
const GeneralPage = dynamic(() => import('./general-page').then((m) => m.GeneralPage), { ssr: false });

/**
 * `/general`: the General's cockpit, the same widget board as `/` with an
 * arrangement of its own (`STARTERS['/general']`, keyed by the path, so its
 * layout is stored apart from the home page's). `?p13=1` opens the former
 * P13 page instead, which no menu entry links to any more.
 */
export function GeneralCockpit() {
  const p13 = useSearchParams()?.get('p13') === '1';
  if (p13) return <GeneralPage />;
  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <CockpitBoard />
    </div>
  );
}
