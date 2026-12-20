/**
 * The agent asks the person into its browser: the card opens the browser over the page they are on
 * (the cockpit included), closing the window leaves the card usable, and "Done", on the card or over
 * the page, closes the window and answers.
 */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { waitUntil } from '../../lib/test-wait';
import {
  applyBrowserHandoffResolution, parseBrowserHandoff, parseBrowserHandoffResolution, type BrowserHandoffView,
} from '@/lib/browser-handoffs';
import type { IslandContent, IslandTab } from '@/lib/island-tree';

const handoff = (over: Partial<BrowserHandoffView> = {}): BrowserHandoffView => ({
  id: 'h1', missionId: 'm1', agent: 'general', kind: 'sign_in', reason: 'Please sign in to the shop again', site: 'shop.example',
  status: 'pending', createdAt: 1, expiresAt: Date.now() + 600_000, resolvedAt: null, ...over,
});

test('only a well formed event becomes a card, and an outcome is final', () => {
  // One object: each call reads the clock, and two reads may fall into different milliseconds.
  const sent = handoff();
  assert.deepEqual(parseBrowserHandoff({ ...sent, url: 'https://shop.example/?token=x' }), sent, 'an address is not taken over');
  assert.equal(parseBrowserHandoff({ ...handoff(), reason: 'one\ntwo' }), null);
  assert.equal(parseBrowserHandoff({ ...handoff(), kind: 'other' }), null);
  assert.equal(parseBrowserHandoffResolution({ id: 'h1', status: 'pending' }), null);
  const done = applyBrowserHandoffResolution(handoff(), parseBrowserHandoffResolution({ id: 'h1', status: 'done', resolvedAt: 5 })!);
  assert.equal(done.status, 'done');
  assert.equal(applyBrowserHandoffResolution(done, { id: 'h1', status: 'expired', resolvedAt: 9 }).status, 'done');
});

async function mount(ctx: TestContext) {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    if (!saved.has(key)) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent']) {
    install(key, key === 'window' ? dom.window : Reflect.get(dom.window, key));
  }
  const server = { calls: [] as string[], held: false, refuse: null as string | null };
  install('fetch', async (url: string, init?: RequestInit) => {
    server.calls.push(`${init?.method ?? 'GET'} ${url.replace('/api/ui/native-browser/', '')}`);
    if (server.refuse) return Response.json({ error: server.refuse }, { status: 409 });
    if (url.endsWith('/open')) { server.held = true; return Response.json({ handoff: handoff() }); }
    if (url.endsWith('/done')) { server.held = false; return Response.json({ handoff: handoff({ status: 'done', resolvedAt: 2 }) }); }
    if (url.endsWith('handoffs/open?mission=m1')) return Response.json({ handoff: server.held ? handoff() : null });
    throw new Error(`unexpected request ${url}`);
  });
  install('IS_REACT_ACT_ENVIRONMENT', true);
  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const bus = await import('@/lib/island-bus');
  // A workspace as the cockpit's frame announces it: it only keeps its tabs.
  let tabs: IslandTab[] = [];
  const edges: string[] = [];
  const publish = () => bus.publishIslandTabs(workspace, tabs, false);
  const workspace = {
    open: (content: IslandContent, edge: string) => { edges.push(edge); tabs = [...tabs, { id: `tab${tabs.length}`, content } as IslandTab]; publish(); return true; },
    setParams: (id: string, params: IslandContent['params']) => { tabs = tabs.map((tab) => (tab.id === id ? { ...tab, content: { ...tab.content, params } } : tab)); publish(); return true; },
    activate: () => {},
    close: (id: string) => { tabs = tabs.filter((tab) => tab.id !== id); publish(); },
  };
  const { PathnameContext, SearchParamsContext } = await import('next/dist/shared/lib/hooks-client-context.shared-runtime');
  const { BrowserHandoffCard } = await import('./browser-handoff-card');
  const { BrowserHandoffBar } = await import('../browser-handoff-bar');
  const { NativeBrowserPanel } = await import('../native-browser-opener');
  const { BrowserToggle } = await import('../browser-toggle');
  const { usePublishedConversation } = await import('@/lib/browser-panel-bus');
  const act = (fn: () => void | Promise<void>) => React.act(async () => { await fn(); });
  const leave = bus.announceIslandWorkspace(workspace);
  await act(publish);
  const root = createRoot(document.getElementById('root')!);
  const errors: string[] = [];
  const CockpitChat = ({ missionId }: { missionId: string | null }) => { usePublishedConversation({ agent: 'general', missionId }); return null; };
  const page = (path: string, ...children: React.ReactNode[]) => act(() => root.render(
    React.createElement(PathnameContext.Provider, { value: path },
      React.createElement(SearchParamsContext.Provider, { value: new URLSearchParams() }, ...children))));
  ctx.after(async () => {
    await act(() => root.unmount());
    leave();
    dom.window.close();
    for (const [key, d] of saved) { if (d) Object.defineProperty(globalThis, key, d); else Reflect.deleteProperty(globalThis, key); }
  });
  return {
    server, errors, edges, page, act, tabs: () => tabs, close: () => act(() => { workspace.close(tabs[0]!.id); }),
    card: (view = handoff()) => React.createElement(BrowserHandoffCard, { key: 'card', handoff: view }),
    bar: () => React.createElement(BrowserHandoffBar, { key: 'bar', agent: 'general', mission: 'm1', visible: true, onError: (message: string) => { errors.push(message); } }),
    opener: () => [React.createElement(NativeBrowserPanel, { key: 'opener' }), React.createElement(BrowserToggle, { key: 'toggle' })],
    chat: (missionId: string | null) => React.createElement(CockpitChat, { key: 'chat', missionId }),
    click: (selector: string) => act(() => { document.querySelector<HTMLButtonElement>(selector)!.click(); }),
    until: (condition: () => boolean, what: string) => waitUntil(React.act, condition, what),
  };
}

test('the card opens the browser of its conversation, survives a closed window, and Done closes and answers', async (t) => {
  const w = await mount(t);
  await w.page('/', w.card());
  assert.match(document.body.textContent ?? '', /general needs you in the browser/);
  assert.match(document.body.textContent ?? '', /Please sign in to the shop again/);

  await w.click('[data-decision="open"]');
  await w.until(() => w.tabs().length === 1, 'the browser window');
  assert.deepEqual(w.edges, ['float']);
  assert.deepEqual(w.tabs()[0]!.content.params, { agent: 'general', mission: 'm1', display: 'auto' });

  await w.close();
  assert.equal(w.server.calls.some((call) => call.endsWith('/done')), false, 'the cross answers nothing');
  await w.until(() => !document.querySelector<HTMLButtonElement>('[data-decision="open"]')!.disabled, 'the card to be usable again');
  await w.click('[data-decision="open"]');
  await w.until(() => w.tabs().length === 1, 'the browser window again');

  await w.click('[data-decision="done"]');
  await w.until(() => !!document.querySelector('[data-browser-handoff="done"]'), 'the card to show Done');
  assert.equal(w.tabs().length, 0);
  assert.ok(!document.querySelector('button'), 'an answered card has nothing left to click');
  assert.deepEqual(w.server.calls, ['POST handoffs/h1/open', 'POST handoffs/h1/open', 'POST handoffs/h1/done']);
});

test('a browser open on another conversation moves to the one that asks', async (t) => {
  const w = await mount(t);
  const { openInIsland } = await import('@/lib/island-bus');
  const { BROWSER_ISLAND_TYPE } = await import('../native-browser-opener');
  await w.act(() => { openInIsland({ type: BROWSER_ISLAND_TYPE, params: { agent: 'general', mission: 'old', display: 'mobile' } }, { edge: 'float' }); });
  await w.page('/', w.card());
  await w.click('[data-decision="open"]');
  await w.until(() => w.tabs()[0]!.content.params.mission === 'm1', 'the open browser to move');
  assert.equal(w.tabs().length, 1);
  assert.equal(w.tabs()[0]!.content.params.display, 'mobile');
});

test('a refusal opens nothing and leaves the card as it was', async (t) => {
  const w = await mount(t);
  await w.page('/', w.card());
  w.server.refuse = 'desktop away';
  await w.click('[data-decision="open"]');
  await w.until(() => !document.querySelector<HTMLButtonElement>('[data-decision="open"]')!.disabled, 'the card to be usable again');
  assert.equal(w.tabs().length, 0);
  assert.ok(document.querySelector('[data-browser-handoff="pending"]'));
});

test('a closed request offers nothing to click', async (t) => {
  const w = await mount(t);
  for (const status of ['done', 'withdrawn', 'replaced', 'expired'] as const) {
    await w.page('/', w.card(handoff({ id: status, status, resolvedAt: 2 })));
    assert.ok(!document.querySelector('button'), status);
  }
});

test('the bar over the page shows only while the person is on it, and its Done closes the window', async (t) => {
  const w = await mount(t);
  await w.page('/', w.bar());
  assert.ok(!document.querySelector('[data-browser-chrome="handoff"]'));
  await w.page('/', w.card(), w.bar());
  await w.click('[data-browser-handoff] [data-decision="open"]');
  await w.until(() => !!document.querySelector('[data-browser-chrome="handoff"]'), 'the bar');
  w.server.refuse = 'not now';
  await w.click('[data-browser-chrome="handoff"] [data-decision="done"]');
  await w.until(() => w.errors.length === 1, 'the refusal to be said');
  assert.equal(w.tabs().length, 1, 'a refused Done keeps the window');
  w.server.refuse = null;
  await w.click('[data-browser-chrome="handoff"] [data-decision="done"]');
  await w.until(() => w.tabs().length === 0, 'the window to close');
  await w.until(() => !document.querySelector('[data-browser-chrome="handoff"]'), 'the bar to go');
});

test('the browser button is in the cockpit when its chat is, and opens that chat\'s browser', async (t) => {
  const w = await mount(t);
  await w.page('/', ...w.opener());
  assert.ok(!document.querySelector('button'), 'no chat on screen, no button');
  await w.page('/', ...w.opener(), w.chat('m7'));
  await w.until(() => !!document.querySelector('button'), 'the button');
  await w.click('button');
  await w.until(() => w.tabs().length === 1, 'the browser window');
  assert.deepEqual(w.tabs()[0]!.content.params, { agent: 'general', mission: 'm7', display: 'auto' });
  await w.click('button');
  await w.until(() => w.tabs().length === 0, 'the same button to close it');
  await w.page('/', ...w.opener());
  assert.ok(!document.querySelector('button'));
});
