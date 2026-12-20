/**
 * Jobs worker card presentation: cost line, PR link, stall warning, and ETA source.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackendCatalog } from '@/lib/backends';
import type { WorkerJobCard } from '@/lib/worker-jobs';

const CATALOG: BackendCatalog = { backends: [], defaultBackend: '' };
const NOW = Date.UTC(2026, 11, 5, 12, 0);

function card(extra: Partial<WorkerJobCard> = {}): WorkerJobCard {
  return {
    missionId: 'm1',
    agent: 'coder',
    title: 'Ship the fix',
    startedAt: NOW - 5 * 60_000,
    backend: null,
    model: null,
    modelLabel: null,
    progress: null,
    estimatedEndAt: null,
    estimateSource: null,
    cost: null,
    stalledSince: null,
    helpers: [],
    generalHelpers: false,
    ...extra,
  };
}

async function mount(
  row: WorkerJobCard,
  pr: { number: number; url: string } | null = null,
) {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  install('window', dom.window);
  install('self', dom.window);
  for (const key of [
    'document', 'navigator', 'HTMLElement', 'HTMLButtonElement', 'HTMLAnchorElement', 'Element', 'Node',
    'DocumentFragment', 'MutationObserver', 'NodeFilter', 'HTMLInputElement', 'SVGElement', 'Event',
    'CustomEvent', 'FocusEvent', 'MouseEvent', 'PointerEvent', 'KeyboardEvent', 'getComputedStyle',
  ]) {
    install(key, (dom.window as unknown as Record<string, unknown>)[key]);
  }
  install('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
  install('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window));
  install('IS_REACT_ACT_ENVIRONMENT', true);

  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime');
  const { setLocale, getLocale } = await import('@/lib/i18n');
  const previousLocale = getLocale();
  setLocale('en');
  const { WorkerJobCardRow } = await import('./worker-jobs-panel');
  const router = { bfcacheId: 'test', back() {}, forward() {}, refresh() {}, prefetch() {}, push() {}, replace() {} };
  const root = createRoot(document.getElementById('root')!);
  try {
    await React.act(async () => {
      root.render(React.createElement(
        AppRouterContext.Provider,
        { value: router },
        React.createElement('ul', null, React.createElement(WorkerJobCardRow, {
          card: row, now: NOW, catalog: CATALOG, pr,
        })),
      ));
    });
    return {
      async cleanup() {
        await React.act(async () => { root.unmount(); });
        setLocale(previousLocale);
        const globals = globalThis as Record<string, unknown>;
        for (const [key, descriptor] of saved) {
          if (descriptor) Object.defineProperty(globalThis, key, descriptor);
          else delete globals[key];
        }
        dom.window.close();
      },
    };
  } catch (err) {
    setLocale(previousLocale);
    const globals = globalThis as Record<string, unknown>;
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globals[key];
    }
    dom.window.close();
    throw err;
  }
}

test('without cost fields the card has no cost line', async () => {
  const m = await mount(card());
  try {
    assert.ok(!document.querySelector('[data-worker-job-cost]'));
  } finally {
    await m.cleanup();
  }
});

test('the preview row shows Open preview with label and time', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  const opened: string[] = [];
  dom.window.open = ((url: string) => { opened.push(String(url)); return null; }) as typeof dom.window.open;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  install('window', dom.window);
  install('self', dom.window);
  for (const key of [
    'document', 'navigator', 'HTMLElement', 'HTMLButtonElement', 'HTMLAnchorElement', 'Element', 'Node',
    'DocumentFragment', 'MutationObserver', 'NodeFilter', 'HTMLInputElement', 'SVGElement', 'Event',
    'CustomEvent', 'FocusEvent', 'MouseEvent', 'PointerEvent', 'KeyboardEvent', 'getComputedStyle',
  ]) {
    install(key, (dom.window as unknown as Record<string, unknown>)[key]);
  }
  install('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
  install('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window));
  install('IS_REACT_ACT_ENVIRONMENT', true);

  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { setLocale, getLocale } = await import('@/lib/i18n');
  const previousLocale = getLocale();
  setLocale('en');
  const { WorkerJobPreviewRow } = await import('./worker-jobs-panel');
  const root = createRoot(document.getElementById('root')!);
  try {
    await React.act(async () => {
      root.render(React.createElement(WorkerJobPreviewRow, {
        preview: {
          project: 'web',
          url: 'http://localhost:5173/',
          label: 'Vite',
          missionId: 'm-preview',
          updatedAt: NOW - 120_000,
        },
        now: NOW,
      }));
    });
    const open = document.querySelector('[data-worker-job-preview-open]');
    assert.ok(open);
    assert.match(open!.textContent ?? '', /Open preview/);
    assert.match(document.querySelector('[data-worker-job-preview-label]')?.textContent ?? '', /Vite/);
    assert.ok(document.querySelector('[data-worker-job-preview-time]'));
    await React.act(async () => {
      (open as HTMLButtonElement).click();
    });
    assert.deepEqual(opened, ['http://localhost:5173/']);
  } finally {
    await React.act(async () => { root.unmount(); });
    setLocale(previousLocale);
    const globals = globalThis as Record<string, unknown>;
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globals[key];
    }
    dom.window.close();
  }
});

test('a known cost is not shown: the card names the tokens', async () => {
  const m = await mount(card({ cost: { costUsd: 0.42, tokens: 120_000 } }));
  try {
    const line = document.querySelector('[data-worker-job-cost]');
    assert.ok(line);
    assert.doesNotMatch(line!.textContent ?? '', /\$|0\.42/);
    assert.match(line!.textContent ?? '', /120k/);
  } finally {
    await m.cleanup();
  }
});

test('tokens-only missions show tokens without a dollar amount', async () => {
  const m = await mount(card({ cost: { costUsd: null, tokens: 1200 } }));
  try {
    const line = document.querySelector('[data-worker-job-cost]');
    assert.ok(line);
    assert.match(line!.textContent ?? '', /1\.2k Tokens/);
    assert.ok(!/\$/.test(line!.textContent ?? ''));
  } finally {
    await m.cleanup();
  }
});

test('PR link appears only when the mission matches an open pull request', async () => {
  const withPr = await mount(
    card(),
    { number: 42, url: 'https://github.com/acme/app/pull/42' },
  );
  try {
    const link = document.querySelector<HTMLAnchorElement>('[data-worker-job-pr="42"]');
    assert.ok(link);
    assert.equal(link!.getAttribute('href'), 'https://github.com/acme/app/pull/42');
    assert.match(link!.textContent ?? '', /PR #42/);
  } finally {
    await withPr.cleanup();
  }

  const without = await mount(card(), null);
  try {
    assert.ok(!document.querySelector('[data-worker-job-pr]'));
  } finally {
    await without.cleanup();
  }
});

test('stalled_since paints the card yellow and shows quiet time', async () => {
  const stalledAt = NOW - 15 * 60_000;
  const stalled = await mount(card({ stalledSince: stalledAt }));
  try {
    const root = document.querySelector('[data-worker-job="m1"]');
    assert.ok(root);
    assert.ok(root!.hasAttribute('data-worker-job-stalled'));
    assert.match(root!.className, /--warning/);
    const quiet = document.querySelector('[data-worker-job-quiet]');
    assert.ok(quiet);
    assert.match(quiet!.textContent ?? '', /quiet for 15 min/);
  } finally {
    await stalled.cleanup();
  }

  const plain = await mount(card());
  try {
    const root = document.querySelector('[data-worker-job="m1"]');
    assert.ok(root);
    assert.ok(!root!.hasAttribute('data-worker-job-stalled'));
    assert.ok(!document.querySelector('[data-worker-job-quiet]'));
    assert.ok(!/--warning/.test(root!.className));
  } finally {
    await plain.cleanup();
  }
});

test('estimate source labels the ETA; overdue uses the warning token', async () => {
  const history = await mount(card({
    estimatedEndAt: NOW + 10 * 60_000,
    estimateSource: 'history',
  }));
  try {
    const eta = document.querySelector('[data-worker-job-eta]');
    assert.ok(eta);
    const source = document.querySelector('[data-worker-job-eta-source]');
    assert.ok(source);
    assert.match(source!.textContent ?? '', /from experience/);
    assert.ok(!document.querySelector('[data-worker-job-overdue]'));
  } finally {
    await history.cleanup();
  }

  const general = await mount(card({
    estimatedEndAt: NOW + 5 * 60_000,
    estimateSource: 'general',
  }));
  try {
    const source = document.querySelector('[data-worker-job-eta-source]');
    assert.ok(source);
    assert.match(source!.textContent ?? '', /General's estimate/);
  } finally {
    await general.cleanup();
  }

  const overdue = await mount(card({
    estimatedEndAt: NOW - 2 * 60_000,
    estimateSource: 'history',
  }));
  try {
    const hint = document.querySelector('[data-worker-job-overdue]');
    assert.ok(hint);
    assert.match(hint!.textContent ?? '', /longer than expected/);
    assert.match(hint!.className, /--warning/);
    assert.ok(!/destructive|--danger|--error/.test(hint!.className));
  } finally {
    await overdue.cleanup();
  }

  const none = await mount(card());
  try {
    assert.ok(!document.querySelector('[data-worker-job-eta]'));
    assert.ok(!document.querySelector('[data-worker-job-eta-source]'));
    assert.ok(!document.querySelector('[data-worker-job-overdue]'));
  } finally {
    await none.cleanup();
  }
});
