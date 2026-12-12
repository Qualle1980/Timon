/**
 * Settings › System › Maintenance: loads live-update status, disables the
 * update button when not configured, and posts publish/merge only after
 * confirmation.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import '@/lib/i18n-test-locales';

type Call = { method: string; url: string; body: string | null };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function withDom(run: (env: {
  React: typeof import('react');
  render: (element: import('react').ReactElement) => Promise<void>;
}) => Promise<void>): Promise<void> {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    if (!saved.has(key)) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  for (const key of [
    'window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver',
    'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'KeyboardEvent',
    'MouseEvent', 'Event', 'CustomEvent', 'HTMLInputElement', 'HTMLButtonElement',
  ]) {
    const value = (dom.window as unknown as Record<string, unknown>)[key];
    install(key, key === 'window' ? dom.window : typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(dom.window) : value);
  }
  install('IS_REACT_ACT_ENVIRONMENT', true);
  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.getElementById('root')!);
  const render = async (element: import('react').ReactElement) => {
    await React.act(async () => { root.render(element); });
  };
  try {
    await run({ React, render });
  } finally {
    await React.act(async () => { root.unmount(); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
}

async function settle(React: typeof import('react')): Promise<void> {
  await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
}

function installFetch(calls: Call[], liveConfigured: boolean): void {
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async (input: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url: String(input), body: typeof init.body === 'string' ? init.body : null });
      if (String(input) === '/api/ui/maintenance/live-update' && method === 'GET') {
        return json(200, {
          configured: liveConfigured,
          platform: 'win32',
          task: liveConfigured ? 'TIMON-Live-Update' : null,
          lastResult: liveConfigured
            ? { state: 'ok', detail: 'done', from: '0.1.0', to: '0.1.1', at: '2026-01-01T00:00:00.000Z' }
            : null,
        });
      }
      if (String(input) === '/api/ui/maintenance/jobs/latest') {
        return json(200, { job: null, busy: false });
      }
      if (String(input) === '/api/ui/maintenance/live-update' && method === 'POST') {
        return json(200, { started: true });
      }
      if (String(input) === '/api/ui/maintenance/publish' && method === 'POST') {
        return json(200, { started: true, kind: 'publish' });
      }
      if (String(input) === '/api/ui/maintenance/merge' && method === 'POST') {
        return json(200, { started: true, kind: 'merge' });
      }
      return json(404, { error: 'not found' });
    },
  });
}

test('live update stays off when the daemon setting is empty', async () => {
  const realFetch = globalThis.fetch;
  const calls: Call[] = [];
  installFetch(calls, false);
  const { setLocale, getLocale } = await import('@/lib/i18n');
  const previous = getLocale();
  setLocale('en');
  try {
    await withDom(async ({ React, render }) => {
      const { MaintenanceSettings } = await import('./maintenance-settings');
      await render(React.createElement(MaintenanceSettings));
      await settle(React);
      const button = document.querySelector('[data-testid="maintenance-live-update"]') as HTMLButtonElement;
      assert.ok(button);
      assert.equal(button.disabled, true);
      assert.match(document.body.textContent ?? '', /not configured/i);
    });
  } finally {
    setLocale(previous);
    Object.defineProperty(globalThis, 'fetch', { value: realFetch, configurable: true, writable: true });
  }
});

test('publish and merge post only after confirmation', async () => {
  const realFetch = globalThis.fetch;
  const calls: Call[] = [];
  installFetch(calls, true);
  const { answerConfirmsForTests } = await import('@/components/confirm-dialog/confirm-dialog-context');
  const { setLocale, getLocale } = await import('@/lib/i18n');
  const previous = getLocale();
  setLocale('en');
  answerConfirmsForTests(() => true);
  try {
    await withDom(async ({ React, render }) => {
      const { MaintenanceSettings } = await import('./maintenance-settings');
      await render(React.createElement(MaintenanceSettings));
      await settle(React);

      const worktree = document.querySelector('[data-testid="maintenance-worktree"]') as HTMLInputElement;
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      await React.act(async () => {
        setValue.call(worktree, 'D:\\wt\\timon-wartung');
        worktree.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await React.act(async () => {
        (document.querySelector('[data-testid="maintenance-publish"]') as HTMLButtonElement).click();
      });
      await settle(React);

      const pr = document.querySelector('[data-testid="maintenance-pr"]') as HTMLInputElement;
      await React.act(async () => {
        setValue.call(pr, '42');
        pr.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await React.act(async () => {
        (document.querySelector('[data-testid="maintenance-merge"]') as HTMLButtonElement).click();
      });
      await settle(React);

      const publish = calls.find((c) => c.url === '/api/ui/maintenance/publish' && c.method === 'POST');
      const merge = calls.find((c) => c.url === '/api/ui/maintenance/merge' && c.method === 'POST');
      assert.deepEqual(JSON.parse(publish?.body ?? '{}'), { worktree: 'D:\\wt\\timon-wartung' });
      assert.deepEqual(JSON.parse(merge?.body ?? '{}'), { pr: 42 });
    });
  } finally {
    answerConfirmsForTests(null);
    setLocale(previous);
    Object.defineProperty(globalThis, 'fetch', { value: realFetch, configurable: true, writable: true });
  }
});
