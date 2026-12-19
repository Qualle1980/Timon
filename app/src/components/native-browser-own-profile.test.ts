import assert from 'node:assert/strict';
import test from 'node:test';
import { openableProfiles } from '@/lib/native-browser';
import { waitUntil } from '@/lib/test-wait';

const general = { id: 'bp-general', name: 'General', scope_kind: 'general', scope_ref: null };
const project = { id: 'bp-project', name: 'Project x', scope_kind: 'project', scope_ref: 'x' };
const music = { id: 'bp-music', name: 'Flow Music', scope_kind: 'custom', scope_ref: null };

test('only profiles made on purpose are offered, never the one already assigned', () => {
  assert.deepEqual(openableProfiles([general, project, music], general.id), [music]);
  assert.deepEqual(openableProfiles([general, music], music.id), []);
  assert.deepEqual(openableProfiles([general, project], null), []);
});

test('in a chat with a bound profile the person opens one of their own and goes back; agent and mission stay untouched', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/chat?agent=orphan&mission=m1', pretendToBeVisual: true });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'Node', 'Event', 'CustomEvent', 'KeyboardEvent', 'MutationObserver', 'getComputedStyle']) {
    install(key, key === 'window' ? dom.window : (dom.window as unknown as Record<string, unknown>)[key]);
  }
  install('IS_REACT_ACT_ENVIRONMENT', true);
  install('ResizeObserver', class { constructor(private callback: () => void) {} observe() { this.callback(); } disconnect() {} });
  dom.window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as Window['matchMedia'];
  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { PathnameContext, SearchParamsContext } = await import('next/dist/shared/lib/hooks-client-context.shared-runtime');
  const { WorkspaceLayoutProvider } = await import('./workspace-layout-provider');
  const { NativeBrowserView } = await import('./native-browser-panel');

  const started: string[] = [];
  const writes: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === '/api/ui/auth/me') return Response.json({ user: { id: 'owner' } });
    if (url === '/api/ui/agents/orphan') return Response.json({ agent: { project: null } });
    if (url.startsWith('/api/ui/layout?')) return Response.json({ layout: { open: true, display: 'auto', width: 520 } });
    if (url.endsWith('/capabilities')) return Response.json({ available: true });
    if (url.endsWith('/profiles')) return Response.json({ profiles: [general, project, music] });
    if (url.includes('/resolve?')) return Response.json({ profile: general });
    const id = /\/([\w-]+)\/command$/.exec(url)?.[1];
    if (!id) { writes.push(`${init?.method ?? 'GET'} ${url}`); return Response.json({}); }
    const action = (JSON.parse(String(init?.body)) as { action: string }).action;
    if (action === 'start') started.push(id);
    return Response.json({ result: { profileId: id, running: true, tabs: [{ id: 't', url: 'https://example.org', title: id }], activeTabId: 't', width: 390, height: 700, control: { holder: 'you', kind: 'human' } } });
  };

  const root = createRoot(document.getElementById('root')!);
  const until = (condition: () => boolean, what: string) => waitUntil(React.act, condition, what);
  const select = (label: string) => document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  const OWN = 'Open a profile of yours (the agent keeps its own)';
  const openOptions = async () => {
    await until(() => !!document.querySelector('button[aria-label="Browser options and profile"]'), 'the options button');
    await React.act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Browser options and profile"]')!.click());
    await until(() => !!select(OWN) && !select(OWN)!.disabled, 'the choice of an own profile');
  };
  const choose = (value: string) => React.act(async () => {
    const node = select(OWN)!;
    node.value = value;
    node.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  try {
    await React.act(async () => root.render(React.createElement(PathnameContext.Provider, { value: '/chat' },
      React.createElement(SearchParamsContext.Provider, { value: new URLSearchParams('agent=orphan&mission=m1') },
        React.createElement(WorkspaceLayoutProvider, { children: React.createElement(NativeBrowserView, {
          agent: 'orphan', mission: 'm1', visible: true, available: true, capabilityError: null, retryCapability: () => {},
          display: 'auto', onDisplay: () => {}, placement: 0,
        }) })))));
    await until(() => started.at(-1) === general.id, 'the bound profile to start');

    await openOptions();
    assert.deepEqual(Array.from(select(OWN)!.options).map((o) => o.textContent), ['Profile of this chat', 'Flow Music']);
    await choose(music.id);
    await until(() => started.at(-1) === music.id, 'the own profile to start');

    await openOptions();
    assert.equal(select(OWN)!.value, music.id);
    assert.equal(select('Browser profile')!.value, general.id, 'the binding of the mission is still shown');
    await choose('__assigned__');
    await until(() => started.at(-1) === general.id, 'the bound profile to come back');
    assert.deepEqual(writes.filter((w) => w.includes('/config')), [], 'the agent is never rewritten');
  } finally {
    await React.act(async () => root.unmount());
    globalThis.fetch = original;
    for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete (globalThis as Record<string, unknown>)[key]; }
    dom.window.close();
  }
});
