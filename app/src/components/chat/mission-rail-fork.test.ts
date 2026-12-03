/**
 * Forking a mission from the Missions widget: "Fork" in a row's menu calls the
 * fork route with the source mission's agent (this daemon requires one), then
 * opens the fork in an island to the right — or in the chat when no workspace
 * is on screen. A forked row shows its link to the source.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntil } from '../../lib/test-wait';

import type { MissionSummary } from './chat-types';
import type { IslandContent } from '../../lib/island-tree';
import { forkSourceOf } from '../../lib/mission-fork';

function install(key: string, value: unknown) {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

type Call = { method: string; url: string; body: string | null };
const calls: Call[] = [];
let forkStatus = 200;
const ME = { id: 'u-me', email: 'me@example.com', name: 'Me', is_superadmin: false, avatar_url: null };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function setupDom() {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  for (const key of [
    'window', 'self', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'Element', 'Node', 'NodeFilter',
    'DocumentFragment', 'MutationObserver', 'CustomEvent', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'sessionStorage',
  ] as const) install(key, key === 'self' ? dom.window : (dom.window as unknown as Record<string, unknown>)[key]);
  install('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  install('IS_REACT_ACT_ENVIRONMENT', true);
  install('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url, body: typeof init?.body === 'string' ? init.body : null });
    if (url.startsWith('/api/ui/auth/me')) return json({ user: ME });
    if (/^\/api\/ui\/missions\/[^/?]+\/fork$/.test(url)) {
      return forkStatus === 200 ? json({ missionId: 'm-fork', summary: 's', cached: false }) : json({ error: 'fork_failed' }, forkStatus);
    }
    return json({}, 404);
  });
  return dom;
}
let domReady: ReturnType<typeof setupDom> | null = null;

async function mount(missions: MissionSummary[]) {
  const dom = await (domReady ??= setupDom());
  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { MissionRail } = await import('./mission-rail');

  const picked: string[] = [];
  let reloads = 0;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await React.act(async () => {
    root.render(React.createElement(MissionRail, {
      agentId: 'demo.main',
      missions,
      currentMissionId: null,
      onPick: (id: string) => { picked.push(id); },
      onNew: () => {},
      archiveScope: { project: 'demo' },
      onMissionsChanged: () => { reloads += 1; },
    }));
  });
  const until = (condition: () => boolean, what: string) => waitUntil(React.act, condition, what);
  const rowOf = (missionTitle: string) => Array.from(document.querySelectorAll<HTMLElement>('[data-mission-row]'))
    .find((node) => node.textContent?.includes(missionTitle));
  const items = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
  const item = (label: string) => items().find((b) => b.textContent?.trim() === label);
  const rightClick = async (missionTitle: string) => {
    await until(() => !!rowOf(missionTitle), `the row of "${missionTitle}"`);
    await React.act(async () => {
      rowOf(missionTitle)!.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    await until(() => items().length > 0, `the menu of "${missionTitle}" to open`);
  };
  const click = async (node: HTMLElement) => { await React.act(async () => { node.click(); }); };
  const unmount = async () => { await React.act(async () => { root.unmount(); }); host.remove(); };
  return { React, until, rowOf, item, rightClick, click, picked, reloads: () => reloads, unmount };
}

function mission(id: string, title: string, extra: Partial<MissionSummary> = {}): MissionSummary {
  return { id, mission: title, title, status: 'completed', running: false, started_at: 1, ended_at: 2, agent_name: 'demo.coder', owner: { id: ME.id, name: ME.name, avatar_url: null }, ...extra };
}

test('Fork sits beside Rename, calls the fork route with the source agent, and opens the fork on the right', async () => {
  calls.length = 0;
  forkStatus = 200;
  const { announceIslandWorkspace, publishIslandTabs } = await import('../../lib/island-bus');
  const opened: { content: IslandContent; edge: string }[] = [];
  const handle = {
    open: (content: IslandContent, edge: string) => { opened.push({ content, edge }); return true; },
    activate: () => {},
    close: () => {},
  };
  const release = announceIslandWorkspace(handle);
  publishIslandTabs(handle, [], false);
  const ui = await mount([mission('m-1', 'Source one')]);
  try {
    await ui.rightClick('Source one');
    await ui.until(() => !!ui.item('Fork'), 'a Fork entry in the menu');
    const labels = Array.from(document.querySelectorAll('[role="menuitem"]')).map((b) => b.textContent?.trim());
    assert.equal(labels.indexOf('Fork'), labels.indexOf('Rename') + 1, 'Fork joins Rename');
    await ui.click(ui.item('Fork')!);
    await ui.until(() => opened.length === 1, 'the fork to open in an island');
    const fork = calls.find((c) => c.url === '/api/ui/missions/m-1/fork');
    assert.equal(fork?.method, 'POST');
    assert.deepEqual(JSON.parse(fork?.body ?? 'null'), { agent: 'demo.coder' }, 'the source mission\'s agent');
    assert.equal(opened[0]?.edge, 'right');
    assert.deepEqual(opened[0]?.content.params, { agent: 'demo.coder', missionId: 'm-fork', fresh: false });
    assert.deepEqual(ui.picked, [], 'the open chat stays on its mission');
    await ui.until(() => ui.reloads() === 1, 'the list to be read again');
  } finally {
    release();
    await ui.unmount();
  }
});

test('with no workspace on screen, the chat opens the fork', async () => {
  calls.length = 0;
  forkStatus = 200;
  const ui = await mount([mission('m-2', 'Lone one')]);
  try {
    await ui.rightClick('Lone one');
    await ui.until(() => !!ui.item('Fork'), 'a Fork entry in the menu');
    await ui.click(ui.item('Fork')!);
    await ui.until(() => ui.picked.length === 1, 'the chat to open the fork');
    assert.deepEqual(ui.picked, ['m-fork']);
  } finally {
    await ui.unmount();
  }
});

test('a refused fork opens nothing', async () => {
  calls.length = 0;
  forkStatus = 400;
  const ui = await mount([mission('m-3', 'Stuck one')]);
  try {
    await ui.rightClick('Stuck one');
    await ui.until(() => !!ui.item('Fork'), 'a Fork entry in the menu');
    await ui.click(ui.item('Fork')!);
    await ui.until(() => calls.some((c) => c.url.endsWith('/fork')), 'the fork call');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(ui.picked, []);
    assert.equal(ui.reloads(), 0);
  } finally {
    forkStatus = 200;
    await ui.unmount();
  }
});

test('a forked row shows its link to the source', async () => {
  const ui = await mount([
    mission('m-4', 'Child one (fork)', { forked_from: 'm-src', forked_from_title: 'Child one' }),
    mission('m-5', 'Hidden child', { forked_from: 'm-hidden', forked_from_title: null }),
    mission('m-6', 'Plain one'),
  ]);
  try {
    await ui.until(() => !!ui.rowOf('Plain one'), 'the rows');
    const badge = ui.rowOf('Child one (fork)')?.querySelector<HTMLElement>('[data-forked-from]');
    assert.equal(badge?.dataset.forkedFrom, 'm-src');
    assert.equal(badge?.getAttribute('title'), 'Forked from “Child one”');
    assert.equal(ui.rowOf('Hidden child')?.querySelector('[data-forked-from]')?.getAttribute('title'), 'Forked from another conversation');
    assert.ok(!ui.rowOf('Plain one')?.querySelector('[data-forked-from]'), 'a plain row has no fork badge');
  } finally {
    await ui.unmount();
  }
});

test('forkSourceOf reads the row\'s link', () => {
  assert.equal(forkSourceOf({}), null);
  assert.equal(forkSourceOf({ forked_from: null }), null);
  assert.deepEqual(forkSourceOf({ forked_from: 'a', forked_from_title: '  ' }), { id: 'a', title: null });
  assert.deepEqual(forkSourceOf({ forked_from: 'a', forked_from_title: 'Src' }), { id: 'a', title: 'Src' });
});
