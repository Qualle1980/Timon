'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { BROWSER_PANEL_CONTEXT, BROWSER_PANEL_CONTEXT_QUERY, BROWSER_PANEL_OPEN, BROWSER_PANEL_QUERY, BROWSER_PANEL_TOGGLE, publishBrowserPanelState, type BrowserMissionContext } from '@/lib/browser-panel-bus';
import { activateIslandTab, closeIslandTab, islandTabOf, openInIsland, readIslandBus, setIslandTabParams, useIslandBus } from '@/lib/island-bus';
import type { IslandContent } from '@/lib/island-tree';

/** The browser as a content of the island workspace (`components/browser-island.tsx` registers it). */
export const BROWSER_ISLAND_KEY = 'view';
export const BROWSER_ISLAND_TYPE = `@timon/browser-embedded:${BROWSER_ISLAND_KEY}`;

const agentTab = (agent: string) => islandTabOf(readIslandBus(), BROWSER_ISLAND_TYPE, (p) => p.agent === agent);

/**
 * Shows the browser `missionId` uses, over whatever page is on screen. False when nothing can show
 * it there. A browser of the agent already open on another conversation moves to this one.
 */
export function showAgentBrowser(agent: string, missionId: string): boolean {
  const tab = agentTab(agent);
  if (!tab) return openInIsland({ type: BROWSER_ISLAND_TYPE, params: { agent, mission: missionId, display: 'auto' } }, { edge: 'float' });
  if (tab.content.params.mission !== missionId && !setIslandTabParams(tab.id, { ...tab.content.params, mission: missionId })) return false;
  activateIslandTab(tab.id);
  return true;
}

/** Closes the window only: the pages stay open in the profile, for the agent. */
export function closeAgentBrowser(agent: string): void {
  const tab = agentTab(agent);
  if (tab) closeIslandTab(tab.id);
}

/**
 * "Open the browser", mounted once at the root of the app. The browser has no
 * window any more: it is an island (`browser-island.tsx`), one per agent — a
 * profile has one native view and one control lease. The toggles of the chat
 * and the nav rail (`browser-panel-bus.ts`) land here: the first opens it as a
 * popup over the page, the next one closes it. The chat page names its agent in
 * the address; elsewhere (the cockpit) it is the chat on screen that says so.
 */
export function NativeBrowserPanel() {
  const pathname = usePathname();
  const params = useSearchParams();
  const [chatContext, setChatContext] = useState<BrowserMissionContext | null>(null);
  const agent = pathname === '/chat' ? params.get('agent') || '' : chatContext?.agent ?? '';
  const mission = (pathname === '/chat' ? params.get('mission') : null) || (chatContext?.agent === agent ? chatContext.missionId : null);
  const bus = useIslandBus();
  const islandTab = agent ? islandTabOf(bus, BROWSER_ISLAND_TYPE, (p) => p.agent === agent) : null;
  const tabRef = useRef(islandTab);
  tabRef.current = islandTab;
  const contentRef = useRef<IslandContent | null>(null);
  contentRef.current = agent
    ? { type: BROWSER_ISLAND_TYPE, params: { agent, mission, display: 'auto' } }
    : null;
  useEffect(() => {
    const context = (event: Event) => setChatContext((event as CustomEvent<BrowserMissionContext>).detail);
    window.addEventListener(BROWSER_PANEL_CONTEXT, context);
    window.dispatchEvent(new CustomEvent(BROWSER_PANEL_CONTEXT_QUERY));
    return () => window.removeEventListener(BROWSER_PANEL_CONTEXT, context);
  }, []);
  useEffect(() => {
    const show = () => {
      const tab = tabRef.current;
      if (tab) activateIslandTab(tab.id);
      else if (contentRef.current) openInIsland(contentRef.current, { edge: 'float' });
    };
    const toggle = () => {
      const tab = tabRef.current;
      if (tab) closeIslandTab(tab.id);
      else show();
    };
    const query = () => publishBrowserPanelState(!!tabRef.current);
    window.addEventListener(BROWSER_PANEL_TOGGLE, toggle);
    window.addEventListener(BROWSER_PANEL_QUERY, query);
    window.addEventListener(BROWSER_PANEL_OPEN, show);
    return () => {
      window.removeEventListener(BROWSER_PANEL_TOGGLE, toggle);
      window.removeEventListener(BROWSER_PANEL_QUERY, query);
      window.removeEventListener(BROWSER_PANEL_OPEN, show);
    };
  }, []);
  useEffect(() => { publishBrowserPanelState(!!islandTab); }, [islandTab]);
  return null;
}
