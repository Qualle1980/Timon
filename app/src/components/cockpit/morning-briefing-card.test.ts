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

test('a leftover that vanishes without a record in the Recycle Bin is told as a loss with its path, and one on a drive without a bin as not moved (Wrong: "nothing moved, 1 stayed" and "no answer for this item")', async () => {
  const React = (await import('react')).default;
  Object.defineProperty(globalThis, 'React', { value: React, configurable: true, writable: true });
  const { createRoot } = await import('react-dom/client');
  const { waitUntil } = await import('@/lib/test-wait');
  const { MorningBriefingCard } = await import('./morning-briefing-card');

  const gone = 'E:\\work\\tmp\\gone.log';
  const kept = 'E:\\work\\tmp\\kept.log';
  const asked: unknown[] = [];
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('/own-scratch-leftovers/trash')) {
      asked[asked.length] = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({
        results: [
          { path: gone, outcome: 'lost', detail: 'the path is gone but the Recycle Bin holds no record of it: it may have been deleted for good' },
          { path: kept, outcome: 'failed', detail: 'not moved: an earlier item on this drive vanished without a record in the Recycle Bin', noBin: true },
        ],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      enabled: true,
      briefing: {
        id: 'b2', day: '2026-12-22', createdAt: 1, seenAt: null, removedFromListAt: null,
        briefing: {
          day: '2026-12-22', createdAt: 1, since: 0,
          sections: [{
            key: 'to_delete', ok: true, count: 2, items: [],
            structuredItems: [
              { type: 'workday_to_delete', name: 'gone.log', path: gone, important: true },
              { type: 'workday_to_delete', name: 'kept.log', path: kept, important: true },
            ],
          }],
        },
      },
    }), { status: 200 });
  }) as typeof fetch;

  const host = document.getElementById('root');
  assert.ok(host);
  const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const all = (id: string) => Array.from(host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`));
  const root = createRoot(host);
  try {
    await React.act(async () => { root.render(React.createElement(MorningBriefingCard)); });
    await waitUntil(React.act, () => !!find('morning-briefing-line'), 'the line');
    await React.act(async () => { find('morning-briefing-line')?.click(); });
    await waitUntil(React.act, () => all('briefing-delete-item').length === 2, 'the two rows');
    for (const box of all('briefing-delete-item')) await React.act(async () => { box.click(); });
    await React.act(async () => { find('briefing-trash-ok')?.click(); });
    await waitUntil(React.act, () => !!find('briefing-trash-status'), 'the answer');

    assert.deepEqual(asked, [{ paths: [gone, kept] }]);
    const status = find('briefing-trash-status');
    assert.equal(status?.getAttribute('role'), 'alert');
    assert.match(status?.textContent ?? '', /1 item is gone without an entry in the Recycle Bin and may be deleted for good/);
    assert.doesNotMatch(status?.textContent ?? '', /stayed/);

    const rows = all('briefing-delete-row');
    assert.equal(rows.length, 2, 'both rows stay in sight');
    const problems = all('briefing-delete-problem').map((p) => p.textContent ?? '');
    assert.match(problems[0] ?? '', /Gone, but not in the Recycle Bin: it may be deleted for good\./);
    assert.ok((problems[0] ?? '').includes(gone), 'the lost row names its whole path');
    assert.match(problems[1] ?? '', /Not moved: this drive has no working Recycle Bin/);
    const boxes = all('briefing-delete-item') as HTMLInputElement[];
    assert.deepEqual(boxes.map((b) => [b.disabled, b.checked]), [[true, false], [false, true]], 'what is gone cannot be sent again; what stayed keeps its tick');
  } finally {
    await React.act(async () => { root.unmount(); });
    globalThis.fetch = savedFetch;
  }
});
