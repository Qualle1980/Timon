/**
 * The Git stack's shortcut to the "Pull requests" setting: while the project
 * merges its jobs locally, the Pull requests and Jobs tabs show one short line
 * and an icon (never a labelled button in a 300 px widget) that opens the
 * setting's own dialog. Gone in pull request mode. An account without
 * `projects:manage` reads the mode alone and gets the line, never the
 * shortcut: the setting itself is not even asked.
 */
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';

type Who = 'reader' | 'manager';
type Call = { url: string; method: string };

const LOCAL = {
  mode: 'local', remote: 'origin', target: 'main', forge: 'github', account: null, gh_config_dir: null,
  branch_prefix: 'feat/', remote_url: null,
};
const PR = { ...LOCAL, mode: 'pr', account: 'acme-bot', remote_url: 'git@github.com:acme/widgets.git' };

/** What the read-only listing answers; tests replace it. */
let localPulls = (): Response => Response.json({
  repo: 'acme/widgets',
  pulls: [
    { number: 5, title: 'Add <b>checkout</b>', url: 'https://github.com/acme/widgets/pull/5', isDraft: false },
    { number: 6, title: 'Draft idea', url: 'https://github.com/acme/widgets/pull/6', isDraft: true },
    { number: 7, title: 'Not a GitHub link', url: 'javascript:alert(1)', isDraft: false },
  ],
});

async function mount(widget: 'pulls' | 'jobs', who: Who, integration: Record<string, unknown>) {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  install('window', dom.window);
  install('self', dom.window);
  for (const key of ['document', 'navigator', 'HTMLElement', 'HTMLButtonElement', 'HTMLSelectElement', 'Element', 'Node',
    'DocumentFragment', 'MutationObserver', 'NodeFilter', 'HTMLInputElement', 'SVGElement', 'Event', 'CustomEvent',
    'FocusEvent', 'MouseEvent', 'PointerEvent', 'KeyboardEvent', 'getComputedStyle', 'localStorage']) {
    install(key, (dom.window as unknown as Record<string, unknown>)[key]);
  }
  install('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
  install('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window));
  install('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  install('IS_REACT_ACT_ENVIRONMENT', true);

  let stored = integration;
  const calls: Call[] = [];
  install('fetch', async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ url, method });
    if (url === '/api/ui/auth/me') {
      return Response.json({ user: { id: 'u1', email: 'a@b.c' }, can: { 'projects:manage': who === 'manager' }, prefs: {} });
    }
    if (url === '/api/ui/projects') return Response.json({ projects: [{ slug: 'acme', name: 'Acme' }] });
    if (url === '/api/ui/projects/acme/integration/mode') {
      return Response.json({ mode: stored.mode, configured: stored.mode === 'pr', valid: true });
    }
    if (url === '/api/ui/projects/acme/integration') {
      if (who !== 'manager') return Response.json({ error: 'forbidden', code: 'account_lacks_permission' }, { status: 403 });
      if (method === 'PUT') stored = { ...stored, ...(JSON.parse(String(init.body)) as Record<string, unknown>) };
      return Response.json({ integration: stored, configured: stored.mode === 'pr' });
    }
    if (url === '/api/ui/projects/acme/pull-requests') {
      if (who !== 'manager') return Response.json({ error: 'forbidden', code: 'account_lacks_permission' }, { status: 403 });
      if (stored.mode !== 'pr') return Response.json({ error: 'integration_not_pr', code: 'integration_not_pr' }, { status: 409 });
      return Response.json({ repo: 'acme/widgets', pulls: [] });
    }
    if (url === '/api/ui/projects/acme/local-pull-requests') {
      if (who !== 'manager') return Response.json({ error: 'forbidden', code: 'account_lacks_permission' }, { status: 403 });
      return localPulls();
    }
    if (url.startsWith('/api/ui/kanban/landings')) return Response.json({ landings: [] });
    if (url === '/api/ui/git-remote/acme/remotes') return Response.json({ remotes: [] });
    return Response.json({ error: 'not_found' }, { status: 404 });
  });

  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { setLocale, getLocale } = await import('@/lib/i18n');
  const previousLocale = getLocale();
  setLocale('en');
  const { refreshMe } = await import('@/hooks/use-me');
  await refreshMe().catch(() => undefined);
  (await import('./pull-requests-model')).forgetPullListsForTests();
  (await import('./git-stack-project')).pickStackProject('acme');
  const { PullRequestsWidget } = await import('./pull-requests-widget');
  const { LandingWidget } = await import('./landing-widget');
  const root = createRoot(document.getElementById('root')!);
  const Widget = widget === 'pulls' ? PullRequestsWidget : LandingWidget;
  await React.act(async () => { root.render(React.createElement(Widget, { handle: null })); });
  const settle = async () => {
    for (let i = 0; i < 8; i += 1) await React.act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  };
  await settle();
  const click = async (el: Element | null) => {
    assert.ok(el);
    await React.act(async () => { (el as HTMLElement).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await settle();
  };
  const type = async (el: Element | null, value: string) => {
    assert.ok(el instanceof dom.window.HTMLInputElement);
    await React.act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set?.call(el, value);
      el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await settle();
  };
  const unmount = async () => {
    await React.act(async () => { root.unmount(); });
    setLocale(previousLocale);
    dom.window.close();
    for (const [k, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, k, descriptor);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  };
  return { document: dom.window.document, calls, click, type, settle, unmount };
}

for (const widget of ['pulls', 'jobs'] as const) {
  test(`${widget}: a project that merges locally gets one line and an icon, not a labelled button`, async () => {
    const view = await mount(widget, 'manager', LOCAL);
    try {
      const empty = view.document.querySelector('[data-local-landing="acme"]');
      assert.ok(empty, 'the local-mode line');
      assert.match(empty.textContent ?? '', /merges its jobs locally/);
      const button = view.document.querySelector('[data-local-landing-setup]');
      assert.ok(button, 'the shortcut');
      assert.equal(button.getAttribute('aria-label'), 'Set up pull requests');
      assert.equal(button.getAttribute('title'), 'Set up pull requests');
      assert.equal(button.textContent, '', 'an icon only: a label would crowd a narrow widget');
    } finally {
      await view.unmount();
    }
  });

  test(`${widget}: no shortcut once the project lands through pull requests`, async () => {
    const view = await mount(widget, 'manager', PR);
    try {
      assert.ok(!view.document.querySelector('[data-local-landing]'));
      assert.ok(!view.document.querySelector('[data-local-landing-setup]'));
    } finally {
      await view.unmount();
    }
  });

  test(`${widget}: without projects:manage the line shows, the setting is not asked and no shortcut is offered`, async () => {
    const view = await mount(widget, 'reader', LOCAL);
    try {
      const empty = view.document.querySelector('[data-local-landing="acme"]');
      assert.ok(empty, 'the local-mode line, read from the mode alone');
      assert.match(empty.textContent ?? '', /merges its jobs locally/);
      assert.ok(!view.document.querySelector('[data-local-landing-setup]'));
      assert.ok(!view.calls.some((c) => c.url === '/api/ui/projects/acme/integration'), 'the setting is never read');
    } finally {
      await view.unmount();
    }
  });

  test(`${widget}: without projects:manage, a project on pull requests gets no local line`, async () => {
    const view = await mount(widget, 'reader', PR);
    try {
      assert.ok(!view.document.querySelector('[data-local-landing]'));
    } finally {
      await view.unmount();
    }
  });
}

test('the shortcut opens the setting\'s own dialog, and turning pull requests on lists them', async () => {
  const view = await mount('pulls', 'manager', LOCAL);
  try {
    await view.click(view.document.querySelector('[data-local-landing-setup]'));
    const dialog = view.document.querySelector('[data-pr-setting-dialog]');
    assert.ok(dialog, 'the "Pull requests" dialog of the project window');
    assert.match(dialog.textContent ?? '', /Pull requests · acme/);
    await view.type(view.document.querySelector('[data-pr-setting-account]'), 'acme-bot');
    await view.click(view.document.querySelector('[data-pr-setting-save]')?.closest('button') ?? null);
    assert.ok(view.calls.some((c) => c.url === '/api/ui/projects/acme/integration' && c.method === 'PUT'), 'saved');
    assert.ok(!view.document.querySelector('[data-pr-setting-dialog]'), 'closed once saved');
    assert.ok(!view.document.querySelector('[data-local-landing]'), 'the local line is gone');
    assert.match(view.document.body.textContent ?? '', /No open pull request\./);
  } finally {
    await view.unmount();
  }
});

test('pulls: a local project lists its open pull requests under the sentence, read only', async () => {
  const view = await mount('pulls', 'manager', LOCAL);
  try {
    const list = view.document.querySelector('[data-local-pulls="acme"]');
    assert.ok(list, 'the read-only list');
    const rows = Array.from(list.querySelectorAll('a'));
    assert.equal(rows.length, 2, 'the link that is not on GitHub is left out');
    assert.equal(rows[0]!.getAttribute('href'), 'https://github.com/acme/widgets/pull/5');
    assert.equal(rows[0]!.getAttribute('rel'), 'noopener noreferrer');
    assert.match(rows[0]!.textContent ?? '', /#5.*Add <b>checkout<\/b>/, 'the title is text, not markup');
    assert.match(rows[1]!.textContent ?? '', /Draft/);
    assert.equal(list.querySelectorAll('button, [role="menu"], [role="menuitem"]').length, 0, 'nothing to act on');
    assert.ok(view.document.querySelector('[data-local-landing="acme"]'), 'the sentence stays above the list');
    assert.ok(!view.calls.some((c) => c.method !== 'GET' && c.url.includes('pull-requests')), 'nothing but reads');
  } finally {
    await view.unmount();
  }
});

test('pulls: when the list cannot be read, the reason is shown beside the sentence', async () => {
  const before = localPulls;
  localPulls = () => Response.json({ error: 'gh is not signed in', code: 'forge_read_failed' }, { status: 502 });
  const view = await mount('pulls', 'manager', LOCAL);
  try {
    assert.ok(view.document.querySelector('[data-local-landing="acme"]'));
    const failed = view.document.querySelector('[data-local-pulls-failed]');
    assert.ok(failed, 'the reason');
    assert.ok((failed.textContent ?? '').length > 20);
    assert.ok(!view.document.querySelector('[data-local-pulls]'));
  } finally {
    localPulls = before;
    await view.unmount();
  }
});

test('pulls: a project without a GitHub remote shows the sentence and no error', async () => {
  const before = localPulls;
  localPulls = () => Response.json({ error: 'No GitHub remote', code: 'pr_repository_unknown' }, { status: 409 });
  const view = await mount('pulls', 'manager', LOCAL);
  try {
    assert.ok(view.document.querySelector('[data-local-landing="acme"]'));
    assert.ok(!view.document.querySelector('[data-local-pulls-failed], [data-local-pulls]'));
  } finally {
    localPulls = before;
    await view.unmount();
  }
});

test('the app passes the list on to the daemon (the widget\'s address has a route)', () => {
  assert.ok(existsSync(new URL('../../app/api/ui/projects/[slug]/local-pull-requests/route.ts', import.meta.url)));
});

test('jobs: the Jobs tab does not list pull requests', async () => {
  const view = await mount('jobs', 'manager', LOCAL);
  try {
    assert.ok(!view.document.querySelector('[data-local-pulls]'));
  } finally {
    await view.unmount();
  }
});
