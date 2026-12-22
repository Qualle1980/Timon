/**
 * The night's one line in the morning: yes and no only where there is something to decide, the
 * report night as text, and nothing at all without a night.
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

const base = {
  id: 'n1', kind: 'video_idea', mode: 'on', state: 'done', endedAt: 1, title: 'A drawn question', summary: 'Two opinions.',
  reason: '', canDecide: true, files: [{ index: 0, name: 'film.mp4', media: 'video' }, { index: 1, name: 'package.md', media: 'text' }], changed: [],
};

async function mount(item: unknown, briefing: boolean) {
  const React = (await import('react')).default;
  Object.defineProperty(globalThis, 'React', { value: React, configurable: true, writable: true });
  const { createRoot } = await import('react-dom/client');
  const { waitUntil } = await import('@/lib/test-wait');
  const { MorningBriefingCard } = await import('./morning-briefing-card');

  const posts: { url: string; body: unknown }[] = [];
  const reads: string[] = [];
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      posts[posts.length] = { url, body: JSON.parse(String(init.body)) };
      return new Response('{}', { status: 200 });
    }
    reads[reads.length] = url;
    if (url.includes('night-shift')) return new Response(JSON.stringify({ item: posts.length ? null : item }), { status: 200 });
    return new Response(JSON.stringify({
      enabled: true,
      briefing: briefing ? {
        id: 'b1', day: '2026-12-23', createdAt: 1, seenAt: null, removedFromListAt: null,
        briefing: { day: '2026-12-23', createdAt: 1, since: 0, sections: [] },
      } : null,
    }), { status: 200 });
  }) as typeof fetch;

  const host = document.getElementById('root');
  assert.ok(host);
  const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const root = createRoot(host);
  await React.act(async () => { root.render(React.createElement(MorningBriefingCard)); });
  await waitUntil(React.act, () => reads.length >= 2, 'both reads');
  await React.act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return {
    host, find, posts, reads,
    click: async (id: string) => {
      const el = find(id);
      assert.ok(el, id);
      await React.act(async () => { el.click(); });
    },
    done: async () => {
      await React.act(async () => { root.unmount(); });
      globalThis.fetch = savedFetch;
    },
  };
}

test('a finished night shows one line with its files, and yes is sent once and takes it away', async () => {
  const view = await mount(base, false);
  try {
    assert.match(view.find('night-shift-row')?.textContent ?? '', /A drawn question/);
    assert.equal(view.host.querySelector('video')?.getAttribute('src'), '/api/ui/night-shift/file/n1/0');
    assert.equal(view.host.querySelector('a[href="/api/ui/night-shift/file/n1/1"]')?.textContent, 'package.md');
    await view.click('night-shift-yes');
    assert.equal(view.posts.length, 1);
    assert.equal(view.posts[0]!.url, '/api/ui/night-shift/decide');
    assert.deepEqual(view.posts[0]!.body, { id: 'n1', decision: 'yes', label: 'Night shift: prepare the publishing package' });
    assert.equal(view.find('night-shift-row'), null);
    assert.equal(view.reads.filter((u) => u.includes('night-shift')).length, 2, 'asked again: a later night may wait behind the answered one');
  } finally {
    await view.done();
  }
});

test('a report night is text without buttons, in sight without opening the briefing and inside it', async () => {
  const view = await mount({ ...base, mode: 'report', state: 'report', canDecide: false, files: [], summary: 'I would do X.' }, true);
  try {
    assert.match(view.find('night-shift-row')?.textContent ?? '', /I would do X\./, 'seen without opening');
    await view.click('morning-briefing-line');
    assert.equal(view.host.querySelectorAll('[data-testid="night-shift-row"]').length, 1);
    assert.match(view.find('night-shift-row')?.textContent ?? '', /I would do X\./);
    assert.equal(view.find('night-shift-yes'), null);
    assert.equal(view.find('night-shift-no'), null);
  } finally {
    await view.done();
  }
});

test('an unfinished video is named as not finished, and a changed main line is warned about', async () => {
  const view = await mount({ ...base, state: 'partial', canDecide: false, changed: ['app'] }, false);
  try {
    assert.match(view.find('night-shift-row')?.textContent ?? '', /Not finished/);
    assert.match(view.find('night-shift-changed')?.textContent ?? '', /app/);
    assert.equal(view.find('night-shift-yes'), null);
  } finally {
    await view.done();
  }
});

test('without a night there is nothing', async () => {
  const view = await mount(null, false);
  try {
    assert.equal(view.host.childElementCount, 0);
  } finally {
    await view.done();
  }
});
