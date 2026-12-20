/**
 * An unread morning briefing is one line on opening; the card that covers the board comes with a
 * click and folds back without marking the briefing read.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
for (const key of ['window', 'document', 'self', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent'] as const) {
  Object.defineProperty(globalThis, key, {
    value: key === 'window' || key === 'self' ? dom.window : (dom.window as unknown as Record<string, unknown>)[key],
    configurable: true, writable: true,
  });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

test('the unread briefing starts as one line, opens on a click and folds back unread', async () => {
  const React = (await import('react')).default;
  Object.defineProperty(globalThis, 'React', { value: React, configurable: true, writable: true });
  const { createRoot } = await import('react-dom/client');
  const { waitUntil } = await import('@/lib/test-wait');
  const { MorningBriefingCard } = await import('./morning-briefing-card');

  const posts: string[] = [];
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') posts[posts.length] = String(input);
    return new Response(JSON.stringify({
      enabled: true,
      briefing: {
        id: 'b1', day: '2026-12-20', createdAt: 1, seenAt: null, removedFromListAt: null,
        briefing: { day: '2026-12-20', createdAt: 1, since: 0, sections: [] },
      },
    }), { status: 200 });
  }) as typeof fetch;

  const host = document.getElementById('root');
  assert.ok(host);
  const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const click = async (id: string) => {
    const el = find(id);
    assert.ok(el, id);
    await React.act(async () => { el.click(); });
  };
  const root = createRoot(host);
  try {
    await React.act(async () => { root.render(React.createElement(MorningBriefingCard)); });
    await waitUntil(React.act, () => !!find('morning-briefing-line'), 'the line');
    assert.equal(!!find('morning-briefing-card'), false, 'nothing covers the board');
    assert.match(find('morning-briefing-line')?.textContent ?? '', /2026-12-20/);

    await click('morning-briefing-line');
    assert.equal(!!find('morning-briefing-card'), true);
    await click('briefing-collapse');
    assert.equal(!!find('morning-briefing-card'), false);
    assert.equal(!!find('morning-briefing-line'), true, 'still there, still unread');
    assert.deepEqual(posts, []);

    await click('morning-briefing-line');
    await click('briefing-seen');
    await waitUntil(React.act, () => host.childElementCount === 0, 'the read briefing is gone');
    assert.match(posts[0] ?? '', /\/b1\/seen$/);
  } finally {
    await React.act(async () => { root.unmount(); });
    globalThis.fetch = savedFetch;
  }
});
