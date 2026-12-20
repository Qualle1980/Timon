import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GENERAL_CONTEXT_WINDOW_SETTING, GENERAL_HANDOFF_THRESHOLD_SETTING, generalContextWindowOf,
  contextLimitShown, generalHandoffStatusOf, generalHandoffThresholdOf, isGeneralChat, parseGeneralContextWindow,
} from './general-context-window';

test('only the install\'s orchestrator on the Claude CLI has the General\'s limit', () => {
  assert.equal(isGeneralChat({ role: 'orchestrator', project: null }, 'claude'), true);
  assert.equal(isGeneralChat({ role: 'orchestrator' }, 'claude@work'), true);
  assert.equal(isGeneralChat({ role: 'orchestrator', project: 'shop' }, 'claude'), false);
  assert.equal(isGeneralChat({ role: 'coder' }, 'claude'), false);
  assert.equal(isGeneralChat({ role: 'orchestrator' }, 'codex'), false);
  assert.equal(isGeneralChat({}, 'claude'), false);
});

test('a limit is typed as in the provider settings, within what the CLI accepts', () => {
  assert.equal(parseGeneralContextWindow('400k'), 400_000);
  assert.equal(parseGeneralContextWindow('1M'), 1_000_000);
  assert.equal(parseGeneralContextWindow('250 000'), 250_000);
  assert.equal(parseGeneralContextWindow('99k'), undefined);
  assert.equal(parseGeneralContextWindow('1.5M'), undefined);
  assert.equal(parseGeneralContextWindow(''), undefined);
  assert.equal(parseGeneralContextWindow('lots'), undefined);
});

test('the limit is read from the settings answer, and nothing else passes for it', () => {
  const body = (value: unknown) => ({ settings: [{ key: 'OTHER', value: 5 }, { key: GENERAL_CONTEXT_WINDOW_SETTING, value }] });
  assert.equal(generalContextWindowOf(body(400_000)), 400_000);
  assert.equal(generalContextWindowOf(body('400000')), null);
  assert.equal(generalContextWindowOf({ settings: [] }), null);
  assert.equal(generalContextWindowOf(null), null);
  assert.equal(generalContextWindowOf({ error: 'forbidden' }), null);
});

test('the threshold is read from the settings answer', () => {
  const body = (value: unknown) => ({ settings: [{ key: GENERAL_CONTEXT_WINDOW_SETTING, value: 400_000 }, { key: GENERAL_HANDOFF_THRESHOLD_SETTING, value }] });
  assert.equal(generalHandoffThresholdOf(body(80)), 80);
  assert.equal(generalHandoffThresholdOf(body(65)), 65);
  // Outside what the daemon accepts, or not a number: the caller keeps its default.
  assert.equal(generalHandoffThresholdOf(body(20)), null);
  assert.equal(generalHandoffThresholdOf(body('80')), null);
  assert.equal(generalHandoffThresholdOf({ settings: [{ key: GENERAL_CONTEXT_WINDOW_SETTING, value: 400_000 }] }), null);
  assert.equal(generalHandoffThresholdOf(null), null);
});

test('79 % of the limit shows no handoff; 80 % shows "coming"; other chats never', () => {
  const limit = 400_000;
  assert.equal(generalHandoffStatusOf({
    general: true, used: Math.floor(limit * 0.79), limit, thresholdPct: 80,
  }), null);
  assert.equal(generalHandoffStatusOf({
    general: true, used: Math.ceil(limit * 0.80), limit, thresholdPct: 80,
  }), 'coming');
  assert.equal(generalHandoffStatusOf({
    general: false, used: limit, limit, thresholdPct: 80,
  }), null, 'a non-General chat never shows the handoff hint');
  assert.equal(generalHandoffStatusOf({
    general: true, used: limit, limit, thresholdPct: 80, reported: 'running',
  }), 'running', 'a daemon status wins over the percentage');
  assert.equal(generalHandoffStatusOf({
    general: true, used: 10_000, limit: null, thresholdPct: 80,
  }), null);
});

test('the General\'s ring never falls back to the model\'s window while its own limit is not known', () => {
  assert.equal(contextLimitShown(true, 1_000_000, 400_000), 400_000);
  assert.equal(contextLimitShown(true, 200_000, 400_000), 200_000, 'never above the model');
  assert.equal(contextLimitShown(true, null, 400_000), 400_000);
  assert.equal(contextLimitShown(true, 1_000_000, undefined), null, 'no denominator rather than another one');
  assert.equal(contextLimitShown(true, 1_000_000, null), 1_000_000, 'a daemon without this limit');
  assert.equal(contextLimitShown(false, 1_000_000, undefined), 1_000_000, 'any other chat');
});

type Dom = { window: Window & typeof globalThis };

async function withDom<T>(run: (dom: Dom, react: typeof import('react')) => Promise<T>): Promise<T> {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  const globals = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown): void => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  install('self', dom.window);
  for (const key of [
    'window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'BroadcastChannel',
  ] as const) {
    install(key, key === 'window' ? dom.window : (dom.window as unknown as Record<string, unknown>)[key]);
  }
  install('IS_REACT_ACT_ENVIRONMENT', true);
  const React = await import('react');
  try {
    return await run(dom as unknown as Dom, React);
  } finally {
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globals[key];
    }
  }
}

test('the General\'s ring re-reads its limit when settings change, without a reload', async () => {
  await withDom(async (_dom, React) => {
    const { createRoot } = await import('react-dom/client');
    const { waitUntil } = await import('./test-wait');
    const { useGeneralContextWindow } = await import('./general-context-window');
    const { announceSettingsChanged } = await import('./settings-changed');

    let limit = 400_000;
    let threshold = 80;
    let reads = 0;
    const savedFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.startsWith('/api/ui/settings') && method === 'GET') {
        reads += 1;
        return new Response(JSON.stringify({
          settings: [
            { key: GENERAL_CONTEXT_WINDOW_SETTING, value: limit },
            { key: GENERAL_HANDOFF_THRESHOLD_SETTING, value: threshold },
          ],
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    let tokens: number | null | undefined = null;
    let thresholdPct = 0;
    function Probe(): null {
      const state = useGeneralContextWindow(true);
      tokens = state.tokens;
      thresholdPct = state.thresholdPct;
      return null;
    }
    const host = document.getElementById('root');
    assert.ok(host);
    const root = createRoot(host);
    try {
      await React.act(async () => { root.render(React.createElement(Probe)); });
      await waitUntil(React.act, () => tokens === 400_000, 'the first limit');
      assert.equal(thresholdPct, 80);
      assert.equal(reads, 1);

      limit = 250_000;
      threshold = 70;
      await React.act(async () => { announceSettingsChanged(GENERAL_CONTEXT_WINDOW_SETTING); });
      await waitUntil(React.act, () => tokens === 250_000 && thresholdPct === 70, 'the new limit without a reload');
      assert.equal(reads, 2);

      // An unrelated setting does not re-read the ring.
      await React.act(async () => { announceSettingsChanged('TIMON_THEME'); });
      await waitUntil(React.act, () => true, 'a tick after an unrelated setting');
      assert.equal(reads, 2);

      await React.act(async () => { root.unmount(); });
      announceSettingsChanged(GENERAL_CONTEXT_WINDOW_SETTING);
      assert.equal(reads, 2, 'an unmounted ring stops listening');
    } finally {
      globalThis.fetch = savedFetch;
    }
  });
});

test('a second chat of the General shows the same limit at once, and a failed read does not change it', async () => {
  await withDom(async (_dom, React) => {
    const { createRoot } = await import('react-dom/client');
    const { waitUntil } = await import('./test-wait');
    const { useGeneralContextWindow } = await import('./general-context-window');
    const savedFetch = globalThis.fetch;
    let answer = new Response(JSON.stringify({ settings: [{ key: GENERAL_CONTEXT_WINDOW_SETTING, value: 400_000 }] }), { status: 200 });
    let reads = 0;
    globalThis.fetch = (async () => { reads += 1; return answer.clone(); }) as typeof fetch;
    const seen = new Set<number | null | undefined>();
    function Probe(): null { seen.add(useGeneralContextWindow(true).tokens); return null; }
    const host = document.getElementById('root');
    assert.ok(host);
    try {
      const first = createRoot(host);
      await React.act(async () => { first.render(React.createElement(Probe)); });
      await waitUntil(React.act, () => seen.has(400_000), 'the limit in the first view');
      await React.act(async () => { first.unmount(); });

      seen.clear();
      reads = 0;
      answer = new Response('{}', { status: 500 });
      const second = createRoot(host);
      await React.act(async () => { second.render(React.createElement(Probe)); });
      await waitUntil(React.act, () => reads === 1, 'the read of the second view');
      assert.deepEqual([...seen], [400_000]);
      await React.act(async () => { second.unmount(); });
    } finally {
      globalThis.fetch = savedFetch;
    }
  });
});
