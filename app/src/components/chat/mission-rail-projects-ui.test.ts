/**
 * The chat list by project and the project chip above the chat, mounted: what a picked project
 * shows, the way back to every chat, the folded automatic chats, and a chip that never names the
 * project of the chat shown before. The cutting itself is covered by `lib/mission-rail-projects.test.ts`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntil } from '../../lib/test-wait';

import type { MissionSummary } from './chat-types';

const asked: { url: string; method: string; body: unknown }[] = [];
/** What the daemon has on file for each chat. */
const filed: Record<string, string[]> = {};
/** The rows of `?project=`, as the daemon would answer. */
let projectRows: MissionSummary[] = [];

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
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { project: string; linked: boolean } : null;
    asked.push({ url, method, body });
    if (url === '/api/ui/projects') return Response.json({ projects: [{ slug: 'studio', name: 'Studio' }, { slug: 'salon', name: 'Salon' }] });
    const own = /^\/api\/ui\/missions\/([^/]+)\/projects$/.exec(url);
    if (own) {
      const id = own[1]!;
      if (body) filed[id] = body.linked ? [body.project, ...(filed[id] ?? [])] : (filed[id] ?? []).filter((p) => p !== body.project);
      return Response.json({ id, projects: filed[id] ?? [] });
    }
    if (url.startsWith('/api/ui/missions?') && url.includes('project=')) return Response.json({ missions: projectRows });
    return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
  });
  return dom;
}
let domReady: ReturnType<typeof setupDom> | null = null;

/** Mounts `element()` on the cockpit, its board on `focus` (null: all projects). */
async function mountOnBoard(focus: string | null, element: (React: typeof import('react')) => Promise<import('react').ReactElement>) {
  await (domReady ??= setupDom());
  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { PathnameContext, SearchParamsContext } = await import('next/dist/shared/lib/hooks-client-context.shared-runtime');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = async (next: typeof element) => {
    const child = await next(React);
    await React.act(async () => {
      root.render(React.createElement(PathnameContext.Provider, { value: '/' },
        React.createElement(SearchParamsContext.Provider, { value: new URLSearchParams(focus ? `focus=${focus}` : '') as never }, child)));
    });
  };
  await render(element);
  const until = (condition: () => boolean, what: string) => waitUntil(React.act, condition, what);
  const click = async (el: Element | null | undefined) => {
    assert.ok(el, 'nothing to click');
    await React.act(async () => { (el as HTMLElement).click(); });
  };
  const unmount = async () => { await React.act(async () => { root.unmount(); }); host.remove(); };
  return { host, until, click, render, unmount, React };
}

function chat(id: string, projects: string[], extra: Partial<MissionSummary> = {}): MissionSummary {
  return { id, mission: id, title: `Chat ${id}`, status: 'completed', running: false, started_at: 10, ended_at: 11, conversation_projects: projects, ...extra };
}
const rail = (missions: MissionSummary[], current: string | null = null) => async (React: typeof import('react')) => {
  const { MissionRail } = await import('./mission-rail');
  return React.createElement(MissionRail, { agentId: 'jarvis', missions, currentMissionId: current, onPick: () => {}, onNew: () => {}, archiveScope: { project: null } });
};
const shown = (host: HTMLElement) => Array.from(host.querySelectorAll<HTMLElement>('[data-mission-row]')).map((el) => el.dataset.missionRow);

const LIST = [chat('both', ['studio', 'salon']), chat('free', []), chat('woken', [], { source_channel: 'wake' }), chat('shop', ['salon'])];

test('a picked project shows its chats, older ones too, and one click shows every chat', async () => {
  projectRows = [chat('old', ['studio'], { started_at: 1 }), chat('worker', [], { agent_name: 'studio.coder' })];
  const ui = await mountOnBoard('studio', rail(LIST));
  try {
    await ui.until(() => shown(ui.host).length === 2, 'the chats of the project');
    assert.deepEqual(shown(ui.host), ['both', 'old']);
    const scope = () => ui.host.querySelector<HTMLElement>('[data-mission-project-scope]');
    await ui.until(() => !!scope()?.textContent?.includes('Chats of Studio'), 'the project in words');
    await ui.click(ui.host.querySelector('[data-mission-project-toggle]'));
    assert.deepEqual(shown(ui.host), ['both', 'shop', 'free'], 'every chat once, the automatic one folded');
    await ui.click(ui.host.querySelector('[data-mission-project-toggle]'));
    assert.deepEqual(shown(ui.host), ['both', 'old']);
  } finally { await ui.unmount(); projectRows = []; }
});

test('a project without a chat says so, with the way to all chats in sight', async () => {
  const ui = await mountOnBoard('empty', rail(LIST));
  try {
    await ui.until(() => ui.host.textContent!.includes('No chat in this project yet.'), 'the empty state');
    assert.ok(ui.host.querySelector('[data-mission-project-toggle]'));
  } finally { await ui.unmount(); }
});

test('without a project the list is grouped; automatic chats unfold at a click, and the open one is never folded', async () => {
  const ui = await mountOnBoard(null, rail(LIST));
  try {
    const keys = () => Array.from(ui.host.querySelectorAll<HTMLElement>('[data-mission-section]')).map((el) => el.dataset.missionSection);
    assert.deepEqual(keys(), ['project:studio', 'project:salon', 'none', 'automatic']);
    assert.deepEqual(shown(ui.host), ['both', 'shop', 'free']);
    assert.equal(ui.host.querySelector('[data-also-in]')?.getAttribute('title'), 'Also in Salon');
    await ui.click(ui.host.querySelector('[data-mission-section="automatic"] button[aria-expanded]'));
    assert.deepEqual(shown(ui.host), ['both', 'shop', 'free', 'woken']);
    await ui.click(ui.host.querySelector('[data-mission-section="automatic"] button[aria-expanded]'));
    await ui.render(rail(LIST, 'woken'));
    assert.ok(shown(ui.host).includes('woken'), 'the chat on screen stays in the list');
  } finally { await ui.unmount(); }
});

test('the chip names the chat\'s project, files it at a click, and a blank chat never keeps the old project', async () => {
  filed.one = ['studio'];
  const chip = (missionId: string | null, startProject: string | null) => async (React: typeof import('react')) => {
    const { ChatProjectChip } = await import('../../plugins-client/agent-chat/chat-project-chip');
    return React.createElement(ChatProjectChip, { missionId, startProject });
  };
  const ui = await mountOnBoard(null, chip('one', null));
  try {
    await ui.until(() => ui.host.textContent === 'Studio', 'the project of the chat');
    await ui.render(chip(null, null));
    assert.equal(ui.host.textContent, 'No project', 'a new, empty chat');
    assert.equal(ui.host.querySelector('button'), null, 'there is no chat to file yet');
    await ui.render(chip(null, 'salon'));
    assert.equal(ui.host.textContent, 'Salon');
    await ui.render(chip('two', null));
    await ui.until(() => ui.host.textContent === 'No project', 'a chat without a project');
    // Radix opens its menu on Enter; jsdom has no pointer events.
    const trigger = ui.host.querySelector('button')!;
    await ui.React.act(async () => { trigger.focus(); trigger.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await ui.until(() => !!document.querySelector('[data-chat-project-choice="salon"]'), 'the menu of projects');
    let announced = 0;
    const count = () => { announced += 1; };
    window.addEventListener('timon:projects-changed', count);
    await ui.click(document.querySelector('[data-chat-project-choice="salon"]'));
    await ui.until(() => announced > 0, 'the chat list is told to read again');
    window.removeEventListener('timon:projects-changed', count);
    const put = asked.find((a) => a.method === 'PUT');
    assert.deepEqual(put, { url: '/api/ui/missions/two/projects', method: 'PUT', body: { project: 'salon', linked: true } });
    assert.deepEqual(filed.two, ['salon']);
    await ui.until(() => !!ui.host.textContent?.startsWith('Salon'), 'the new project on the chip');
  } finally { await ui.unmount(); }
});
