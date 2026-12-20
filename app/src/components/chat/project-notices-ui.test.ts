/**
 * The dot on a project, mounted: on its heading in the chat list, in the cockpit's project menu, and
 * cleared by having the project's chat on screen. The reading of the list itself is covered by
 * `lib/project-notices.test.ts`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntil } from '../../lib/test-wait';

import type { MissionSummary } from './chat-types';

/** The dots, as the daemon has them. */
let notices: { project: string; new: boolean; waiting: boolean }[] = [];
const marked: unknown[] = [];

function install(key: string, value: unknown) {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

async function setupDom() {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  for (const key of [
    'window', 'self', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'Element', 'Node', 'NodeFilter',
    'DocumentFragment', 'MutationObserver', 'CustomEvent', 'Event', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'sessionStorage',
  ] as const) install(key, key === 'self' ? dom.window : (dom.window as unknown as Record<string, unknown>)[key]);
  install('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  install('IS_REACT_ACT_ENVIRONMENT', true);
  install('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/ui/projects') return Response.json({ projects: [{ slug: 'studio', name: 'Studio' }, { slug: 'salon', name: 'Salon' }] });
    if (url === '/api/ui/project-notices') return Response.json({ projects: notices });
    if (url === '/api/ui/project-notices/seen') {
      marked.push(JSON.parse(String(init?.body)));
      return Response.json({ projects: [] });
    }
    if (url === '/api/ui/missions/seen/projects') return Response.json({ id: 'seen', projects: ['studio'] });
    return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
  });
}
let domReady: ReturnType<typeof setupDom> | null = null;

async function mount(element: (React: typeof import('react')) => Promise<import('react').ReactElement>) {
  await (domReady ??= setupDom());
  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { PathnameContext, SearchParamsContext } = await import('next/dist/shared/lib/hooks-client-context.shared-runtime');
  const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const child = await element(React);
  await React.act(async () => {
    root.render(React.createElement(AppRouterContext.Provider, { value: { replace() {} } as never },
      React.createElement(PathnameContext.Provider, { value: '/' },
        React.createElement(SearchParamsContext.Provider, { value: new URLSearchParams() as never }, child))));
  });
  return {
    host,
    until: (condition: () => boolean, what: string) => waitUntil(React.act, condition, what),
    /** The window comes back to the front: the dots are read again, as after an event of the stream. */
    readAgain: () => React.act(async () => { document.dispatchEvent(new window.Event('visibilitychange')); }),
    unmount: async () => { await React.act(async () => { root.unmount(); }); host.remove(); notices = []; },
  };
}

function chat(id: string, projects: string[]): MissionSummary {
  return { id, mission: id, title: `Chat ${id}`, status: 'completed', running: false, started_at: 10, ended_at: 11, conversation_projects: projects };
}

test('a heading carries the dot in words: it blinks only while unseen, and what waits has a sign of its own', async () => {
  notices = [{ project: 'studio', new: true, waiting: false }, { project: 'salon', new: false, waiting: true }];
  const ui = await mount(async (React) => {
    const { MissionRail } = await import('./mission-rail');
    return React.createElement(MissionRail, {
      agentId: 'jarvis', missions: [chat('a', ['studio']), chat('b', ['salon']), chat('c', [])], currentMissionId: null,
      onPick: () => {}, onNew: () => {}, archiveScope: { project: null },
    });
  });
  const dot = (key: string) => ui.host.querySelector<HTMLElement>(`[data-mission-section="${key}"] [data-project-notice]`);
  try {
    await ui.until(() => !!dot('project:studio') && !!dot('project:salon'), 'the dots');
    assert.equal(dot('project:studio')?.getAttribute('aria-label'), 'Something new here');
    assert.match(dot('project:studio')?.innerHTML ?? '', /motion-safe:animate-pulse/);
    assert.equal(dot('project:salon')?.getAttribute('aria-label'), 'Something here waits for you');
    assert.equal(dot('project:salon')?.textContent, '!', 'not only a colour');
    assert.doesNotMatch(dot('project:salon')?.innerHTML ?? '', /animate/, 'looked at: it stands still, and stays');
    assert.ok(!dot('none'));
  } finally { await ui.unmount(); }
});

test('the project menu shows the dot of the project on the board, and one for all the others', async () => {
  notices = [{ project: 'salon', new: true, waiting: false }];
  const ui = await mount(async (React) => {
    const { BoardProjectPicker } = await import('../cockpit/board-project-picker');
    return React.createElement(BoardProjectPicker, { focus: 'studio' });
  });
  try {
    await ui.until(() => !!ui.host.querySelector('[data-board-elsewhere] [data-project-notice="new"]'), 'the dot for another project');
    assert.ok(!ui.host.querySelector('button [data-project-notice]'), 'nothing new in the one on the board');
    notices = [{ project: 'studio', new: false, waiting: true }];
    await ui.readAgain();
    await ui.until(() => !!ui.host.querySelector('button [data-project-notice="waiting"]'), 'its own dot');
    assert.ok(!ui.host.querySelector('[data-board-elsewhere]'));
  } finally { await ui.unmount(); }
});

test('a chat on screen counts as seen, also for what arrives while it stays open; another project\'s does not', async () => {
  notices = [{ project: 'salon', new: true, waiting: false }];
  const ui = await mount(async (React) => {
    const { ChatProjectChip } = await import('../../plugins-client/agent-chat/chat-project-chip');
    return React.createElement(ChatProjectChip, { missionId: 'seen', startProject: null });
  });
  try {
    await ui.until(() => ui.host.textContent === 'Studio', 'the project of the chat');
    assert.equal(marked.length, 0, 'the other project stays unseen');
    notices = [{ project: 'studio', new: true, waiting: false }];
    await ui.readAgain();
    await ui.until(() => marked.length === 1, 'looked at');
    assert.deepEqual(marked[0], { mission_id: 'seen' });
  } finally { await ui.unmount(); }
});
