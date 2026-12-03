/**
 * Archiving from the Missions widget: "Archive" in a row's menu explains
 * first (the mission leaves the list, stays in the database, the memory and
 * the search), with a "do not show this again" box kept in the account's
 * preferences; once ticked, the next archive goes straight through. The
 * filter's Archives view lists the archived missions, and "Restore" brings
 * one back.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntil } from '../../lib/test-wait';

import type { MissionSummary } from './chat-types';

function install(key: string, value: unknown) {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

type Call = { method: string; url: string; body: string | null };
const calls: Call[] = [];
let archivedRows: MissionSummary[] = [];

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
    if (url.startsWith('/api/ui/prefs/dismissed-notices')) return json(method === 'GET' ? { dismissed: [] } : { ok: true });
    if (/^\/api\/ui\/missions\/[^/?]+\/(archive|unarchive)$/.test(url)) return json({ ok: true });
    if (url.startsWith('/api/ui/missions?') && url.includes('archived=only')) return json({ missions: archivedRows });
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

  let reloads = 0;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await React.act(async () => {
    root.render(React.createElement(MissionRail, {
      agentId: 'demo.main',
      missions,
      currentMissionId: null,
      onPick: () => {},
      onNew: () => {},
      archiveScope: { project: 'demo' },
      onMissionsChanged: () => { reloads += 1; },
    }));
  });
  const until = (condition: () => boolean, what: string) => waitUntil(React.act, condition, what);
  const rowOf = (missionTitle: string) => Array.from(document.querySelectorAll<HTMLElement>('[data-mission-row]'))
    .find((node) => node.textContent?.includes(missionTitle));
  const items = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
  const item = (label: string) => items().find((b) => b.textContent?.includes(label));
  const rightClick = async (missionTitle: string) => {
    await until(() => !!rowOf(missionTitle), `the row of "${missionTitle}"`);
    await React.act(async () => {
      rowOf(missionTitle)!.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    await until(() => items().length > 0, `the menu of "${missionTitle}" to open`);
  };
  const click = async (node: HTMLElement) => { await React.act(async () => { node.click(); }); };
  const dialog = () => document.querySelector<HTMLElement>('[data-mission-removal-dialog]');
  const unmount = async () => { await React.act(async () => { root.unmount(); }); host.remove(); };
  return { dom, React, until, rowOf, item, rightClick, click, dialog, reloads: () => reloads, unmount };
}

function mission(id: string, title: string): MissionSummary {
  return { id, mission: title, title, status: 'completed', running: false, started_at: 1, ended_at: 2 };
}

test('Archive explains first, then archives; the box keeps the answer for the account', async () => {
  const ui = await mount([mission('m-1', 'First one'), mission('m-2', 'Second one')]);
  try {
    await ui.rightClick('First one');
    const archive = ui.item('Archive');
    assert.ok(archive, 'an Archive entry in the menu');
    await ui.click(archive);
    await ui.until(() => !!ui.dialog(), 'the explanation');
    const text = ui.dialog()!.textContent ?? '';
    assert.match(text, /Archive this mission\?/);
    assert.match(text, /First one/);
    for (const kept of ['database', 'memory', 'search']) assert.ok(text.includes(kept), `says it stays in the ${kept}`);
    assert.equal(calls.filter((c) => c.url.endsWith('/archive')).length, 0, 'nothing archived before the yes');

    const box = ui.dialog()!.querySelector<HTMLInputElement>('[data-mission-removal-skip]')!;
    assert.match(box.parentElement?.textContent ?? '', /Don't show this message again/);
    await ui.click(box);
    await ui.click(ui.dialog()!.querySelector<HTMLButtonElement>('[data-mission-removal-choice="archive"]')!);
    await ui.until(() => !ui.rowOf('First one'), 'the row to leave the list');
    assert.ok(calls.some((c) => c.method === 'POST' && c.url === '/api/ui/missions/m-1/archive'));
    const kept = calls.find((c) => c.method === 'POST' && c.url.startsWith('/api/ui/prefs/dismissed-notices'));
    assert.deepEqual(JSON.parse(kept?.body ?? '{}'), { id: '@timon/missions:mission-archive-explainer' });
    await ui.until(() => ui.reloads() === 1, 'the chat to read its list again');

    await ui.rightClick('Second one');
    await ui.click(ui.item('Archive')!);
    await ui.until(() => !ui.rowOf('Second one'), 'the second row to leave');
    assert.equal(ui.dialog(), null);
    assert.ok(calls.some((c) => c.url === '/api/ui/missions/m-2/archive'));
  } finally {
    await ui.unmount();
  }
});

test('the Archives view lists the archived missions, and Restore brings one back', async () => {
  archivedRows = [mission('m-9', 'Old one')];
  const ui = await mount([mission('m-3', 'Current one')]);
  try {
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Filter missions"]')!;
    await ui.React.act(async () => {
      trigger.focus();
      trigger.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await ui.until(() => !!document.querySelector('[data-mission-view="archives"]'), 'the view choice in the filter');
    await ui.click(document.querySelector<HTMLElement>('[data-mission-view="archives"]')!);
    await ui.until(() => !!ui.rowOf('Old one'), 'the archived mission');
    assert.equal(ui.rowOf('Current one'), undefined, 'the current missions leave the view');
    assert.ok(calls.some((c) => c.url.startsWith('/api/ui/missions?') && c.url.includes('archived=only') && c.url.includes('project=demo')));

    await ui.rightClick('Old one');
    assert.equal(ui.item('Archive'), undefined, 'no Archive in the archives');
    await ui.click(ui.item('Restore')!);
    await ui.until(() => !ui.rowOf('Old one'), 'the restored mission to leave the archives');
    assert.ok(calls.some((c) => c.method === 'POST' && c.url === '/api/ui/missions/m-9/unarchive'));
  } finally {
    await ui.unmount();
  }
});
