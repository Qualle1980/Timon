/**
 * "New conversation" on the chat page (live install, 17/12/2026): a conversation
 * that began blank is pinned in the address bar without telling the router, so
 * `ChatRoute` keeps its key and nothing remounts. The button only changed the
 * address: the old conversation stayed, and took the next message.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

test('New conversation empties the chat page even when the route does not remount it', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', {
    url: 'http://localhost/chat?agent=a',
    pretendToBeVisual: true,
  });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  for (const key of [
    'window', 'self', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'Element',
    'Node', 'NodeFilter', 'DocumentFragment', 'MutationObserver', 'CustomEvent', 'Event',
    'localStorage', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame',
  ] as const) install(key, dom.window[key]);
  const matchMedia = () => ({
    matches: false,
    addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {},
  });
  install('matchMedia', matchMedia);
  Object.assign(dom.window, { matchMedia });
  install('EventSource', class { close() {} addEventListener() {} removeEventListener() {} });
  install('IS_REACT_ACT_ENVIRONMENT', true);

  install('fetch', async (url: string) => {
    if (url.startsWith('/api/ui/missions?')) {
      return Response.json({ missions: [{ id: 'm1', agent: 'a', started_at: 1, last_event_at: 2, running: false }] });
    }
    if (url.startsWith('/api/ui/missions/m1')) {
      return Response.json({
        running: false,
        turn_active: false,
        events: [
          { type: 'user', timestamp: 1, payload: { type: 'user', message: { content: 'the old question' } } },
          { type: 'assistant', timestamp: 2, payload: { type: 'assistant', message: { content: [{ type: 'text', text: 'the old answer' }] } } },
        ],
      });
    }
    if (url === '/api/ui/agents/a') return Response.json({ name: 'a', kind: 'live', model: 'opus', project: null });
    return Response.json({ modules: [], ui: { hidden: [] }, agents: [], missions: [], items: [] });
  });

  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime');
  const { SearchParamsContext, PathnameContext } = await import('next/dist/shared/lib/hooks-client-context.shared-runtime');
  const { WidgetHost } = await import('../components/widget-host/widget-host');
  // The top bar reads the whole install and plays no part here.
  const req = createRequire(import.meta.url);
  const topbar = req.resolve('@/components/topbar');
  req.cache[topbar] = { id: topbar, filename: topbar, loaded: true, exports: { TopBar: () => null }, children: [], paths: [] } as never;
  const { ChatClient } = await import('../app/chat/chat-client');
  const { ThemeProvider } = await import('../components/theme-provider');
  const Chat = ChatClient as React.FunctionComponent<{ routeParams?: URLSearchParams }>;
  const { getLocale, setLocale } = await import('./i18n');
  await import('./i18n-test-locales');
  const locale = getLocale();
  setLocale('en');
  const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
  // What the router still believes after the silent pin: no mission.
  const params = new URLSearchParams('agent=a');
  const root = createRoot(document.getElementById('root')!);
  try {
    await React.act(async () => {
      root.render(
        React.createElement(AppRouterContext.Provider, { value: router as never },
          React.createElement(PathnameContext.Provider, { value: '/chat' },
            React.createElement(SearchParamsContext.Provider, { value: params as never },
              React.createElement(ThemeProvider, null,
                React.createElement(WidgetHost, null,
                  React.createElement(Chat, { routeParams: params })))))),
      );
    });
    await React.act(async () => { await new Promise((resolve) => { setTimeout(resolve, 50); }); });
    assert.match(document.body.textContent ?? '', /the old answer/);
    assert.match(window.location.search, /mission=m1/, 'the conversation on screen is pinned');

    const button = Array.from(document.querySelectorAll('button'))
      .find((b) => /^New conversation$/.test(b.title || b.getAttribute('aria-label') || ''));
    assert.ok(button, 'the New conversation button');
    await React.act(async () => { button.click(); });

    assert.doesNotMatch(document.body.textContent ?? '', /the old answer/);
    assert.equal(new URLSearchParams(window.location.search).get('fresh'), '1');
    assert.equal(new URLSearchParams(window.location.search).get('mission'), null);
  } finally {
    await React.act(async () => { root.unmount(); });
    setLocale(locale);
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
