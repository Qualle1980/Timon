/**
 * french-ok-file: the guillemets are the daemon's search match markers (`snippet()` in db.ts), not French.
 * The mission list's search field: the magnifier opens it, typing asks the
 * daemon once the keystrokes settle, a newer query aborts the request still
 * in flight, and the answer replaces the list until the field is cleared.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntil } from '../../lib/test-wait';

import type { MissionSummary } from './chat-types';

type FetchInit = { signal?: AbortSignal };

const requests: string[] = [];
const signals: Array<AbortSignal | undefined> = [];
let onFetch: (url: string, init?: FetchInit) => Promise<Response> | Response = (url) =>
  url.startsWith('/api/ui/missions/search')
    ? json(HITS)
    : new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });

const HITS = {
  q: 'mobile apps',
  count: 3,
  progress: { cursor: 3, maxEventId: 9, fragments: 3, done: false },
  hits: [
    {
      mission_id: 'm-1', role: 'assistant', ts: Date.now() - 60_000, event_id: 1,
      agent_name: 'acme.main', status: 'completed', started_at: 1,
      mission: 'plan the mobile apps', task_id: 'abcdef1234567890', task_title: 'Ship mobile',
      snippet: 'the «mobile» apps ship',
    },
    {
      mission_id: 'm-1', role: 'user', ts: Date.now() - 30_000, event_id: 2,
      agent_name: 'acme.main', status: 'completed', started_at: 1,
      mission: 'plan the mobile apps', task_id: 'abcdef1234567890', task_title: 'Ship mobile',
      snippet: '«mobile» again',
    },
    {
      mission_id: 'm-2', role: 'prompt', ts: Date.now() - 120_000, event_id: 3,
      agent_name: 'acme.coder', status: 'completed', started_at: 1,
      mission: 'spike', task_id: null, task_title: null, snippet: '«mobile»',
    },
  ],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function install(key: string, value: unknown) {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

let domReady: Promise<{ window: { HTMLInputElement: { prototype: HTMLInputElement }; KeyboardEvent: typeof KeyboardEvent; Event: typeof Event } }> | null = null;

async function setupDom() {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  for (const key of [
    'window', 'self', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'Element', 'Node', 'NodeFilter',
    'DocumentFragment', 'MutationObserver', 'CustomEvent', 'Event', 'InputEvent', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'sessionStorage',
  ] as const) install(key, key === 'self' ? dom.window : (dom.window as unknown as Record<string, unknown>)[key]);
  install('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  install('IS_REACT_ACT_ENVIRONMENT', true);
  install('fetch', async (input: string, init?: FetchInit) => {
    const url = String(input);
    if (url.startsWith('/api/ui/missions/search')) {
      requests.push(url);
      signals.push(init?.signal);
    }
    return onFetch(url, init);
  });
  return dom;
}

function mission(id: string, title: string): MissionSummary {
  return { id, mission: title, title, status: 'completed', running: false, started_at: 1, ended_at: 2 };
}

async function mount() {
  const dom = await (domReady ??= setupDom());
  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { MissionRail } = await import('./mission-rail');
  const picked: string[] = [];
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await React.act(async () => {
    root.render(React.createElement(MissionRail, {
      agentId: 'acme.main',
      missions: [mission('m-list', 'A mission of the normal list')],
      currentMissionId: null,
      onPick: (id: string) => { picked.push(id); },
      onNew: () => {},
    }));
  });
  const until = (condition: () => boolean, what: string) => waitUntil(React.act, condition, what);
  const input = () => document.querySelector<HTMLInputElement>('input[type="search"]');
  const type = async (value: string) => {
    const el = input();
    if (!el) throw new Error('the search field is not open');
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!;
    await React.act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  };
  const toggle = () => document.querySelector<HTMLButtonElement>('[data-mission-search-toggle]')!;
  const unmount = async () => {
    await React.act(async () => { root.unmount(); });
    host.remove();
  };
  return { dom, React, picked, until, input, type, toggle, unmount };
}

test('typing searches, a result reopens its mission, clearing gives the list back', async () => {
  requests.length = 0;
  signals.length = 0;
  onFetch = (url) => url.startsWith('/api/ui/missions/search')
    ? json(HITS)
    : new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
  const ui = await mount();
  try {
    await ui.until(() => !!ui.toggle(), 'the magnifier');
    assert.equal(ui.input(), null, 'the field hides behind the magnifier');
    assert.equal(ui.toggle().getAttribute('aria-pressed'), 'false');
    await ui.React.act(async () => { ui.toggle().click(); });
    await ui.until(() => !!ui.input(), 'the search field');
    assert.equal(document.activeElement, ui.input(), 'opening puts the cursor in the field');
    assert.equal(ui.toggle().getAttribute('aria-pressed'), 'true');
    assert.ok(document.body.textContent?.includes('A mission of the normal list'));
    assert.equal(requests.length, 0, 'an empty field asks nothing');

    await ui.type('mob');
    await ui.type('mobile apps');
    await ui.until(() => document.querySelectorAll('[data-mission-search-row]').length === 2, 'the two missions');
    assert.equal(requests.length, 1, 'keystrokes are debounced into one request');
    assert.ok(requests[0]?.includes('q=mobile+apps'));
    assert.ok(!requests[0]?.includes('q=mob&') && !requests[0]?.endsWith('q=mob'));
    assert.ok(!document.body.textContent?.includes('A mission of the normal list'), 'the results replace the list');
    assert.ok(document.body.textContent?.includes('still being indexed'));

    const first = document.querySelector<HTMLElement>('[data-mission-search-row="m-1"]')!;
    assert.equal(first.querySelector('mark')?.textContent, 'mobile');
    assert.ok(first.textContent?.includes('acme.main'));
    assert.ok(first.textContent?.includes('Agent'));
    assert.equal(document.querySelectorAll('[data-mission-search-row="m-1"]').length, 1, 'two hits of one mission are one row');

    await ui.React.act(async () => { first.querySelector<HTMLButtonElement>('button')!.click(); });
    assert.deepEqual(ui.picked, ['m-1']);

    await ui.React.act(async () => { ui.toggle().click(); });
    assert.ok(ui.input(), 'a field holding a query does not close on the magnifier');
    assert.equal(document.activeElement, ui.input());

    await ui.type('   ');
    await ui.until(() => !!document.body.textContent?.includes('A mission of the normal list'), 'the normal list back');
    assert.equal(document.querySelectorAll('[data-mission-search-row]').length, 0);
    assert.equal(requests.length, 1, 'spaces are not a search');

    const escape = async () => {
      await ui.React.act(async () => {
        ui.input()!.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
    };
    await escape();
    assert.equal(ui.input()?.value, '', 'Escape on a query empties the field');
    assert.ok(ui.input(), 'and keeps it open');
    await escape();
    assert.equal(ui.input(), null, 'Escape on an empty field closes it');
    assert.equal(document.activeElement, ui.toggle());
    assert.equal(ui.toggle().getAttribute('aria-pressed'), 'false');

    await ui.React.act(async () => { ui.toggle().click(); });
    await ui.until(() => !!ui.input(), 'the field again');
    await ui.React.act(async () => { ui.toggle().click(); });
    assert.equal(ui.input(), null, 'the magnifier closes an empty field');
  } finally {
    await ui.unmount();
  }
});

test('an empty answer says nothing matched, and a failed answer does not', async () => {
  requests.length = 0;
  onFetch = (url) => {
    if (!url.startsWith('/api/ui/missions/search')) return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    if (url.includes('q=zzzz')) return json({ q: 'zzzz', count: 0, hits: [], progress: { done: true } });
    return new Response('no', { status: 500 });
  };
  const ui = await mount();
  try {
    await ui.until(() => !!ui.toggle(), 'the magnifier');
    await ui.React.act(async () => { ui.toggle().click(); });
    await ui.until(() => !!ui.input(), 'the search field');

    await ui.type('zzzz');
    await ui.until(() => document.body.textContent?.includes('No mission matches') === true, 'the empty hint');
    assert.equal(document.body.textContent?.includes('The search failed'), false);
    assert.equal(document.querySelectorAll('[data-mission-search-row]').length, 0);
    assert.ok(!document.body.textContent?.includes('A mission of the normal list'));

    await ui.type('boom');
    await ui.until(() => document.body.textContent?.includes('The search failed') === true, 'the failure');
    assert.equal(document.body.textContent?.includes('No mission matches'), false, 'a failure is not “nothing found”');
  } finally {
    await ui.unmount();
  }
});

test('a new query aborts the request still in flight', async () => {
  requests.length = 0;
  signals.length = 0;
  const pending: Array<(body: unknown, status?: number) => void> = [];
  onFetch = (url, init) => {
    if (!url.startsWith('/api/ui/missions/search')) return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    return new Promise((resolve, reject) => {
      const signal = init?.signal;
      const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (signal?.aborted) { fail(); return; }
      signal?.addEventListener('abort', fail, { once: true });
      pending.push((body, status = 200) => {
        signal?.removeEventListener('abort', fail);
        resolve(json(body, status));
      });
    });
  };
  const ui = await mount();
  try {
    await ui.until(() => !!ui.toggle(), 'the magnifier');
    await ui.React.act(async () => { ui.toggle().click(); });
    await ui.until(() => !!ui.input(), 'the search field');
    await ui.type('slow');
    await ui.until(() => requests.length === 1, 'the first request');
    const first = signals[0];
    await ui.type('fast');
    assert.equal(first?.aborted, true, 'the request in flight is aborted');
    await ui.until(() => requests.length === 2, 'the newer request');
    const fast = {
      hits: [{
        mission_id: 'm-fast', role: 'user', ts: Date.now(), event_id: 4,
        agent_name: 'acme.main', status: 'completed', started_at: 1,
        mission: 'Fast mission', task_id: null, task_title: null, snippet: '«fast»',
      }],
      progress: { done: true },
    };
    pending[1]?.(fast);
    await ui.until(() => document.body.textContent?.includes('Fast mission') === true, 'the newer result');
    assert.equal(document.body.textContent?.includes('The search failed'), false, 'aborting is not a failure');
    assert.equal(document.querySelector('[data-mission-search-row="m-fast"]') !== null, true);
  } finally {
    await ui.unmount();
  }
});
