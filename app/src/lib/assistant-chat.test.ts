/**
 * The assistant beside Timon in the General's chat: its lines stand under its
 * own name, and a line written to it goes to the notes route, never to the
 * agent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

/** Every live stream the page opened, in order. */
const streams: FakeStream[] = [];
class FakeStream {
  static readonly CLOSED = 2;
  readyState = 1;
  private readonly handlers = new Map<string, Set<(ev: { data: string }) => void>>();
  constructor(readonly url: string) { streams.push(this); }
  close() { this.readyState = 2; }
  addEventListener(type: string, fn: (ev: { data: string }) => void) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (ev: { data: string }) => void) { this.handlers.get(type)?.delete(fn); }
  emit(type: string, body: unknown) {
    for (const fn of [...(this.handlers.get(type) ?? [])]) fn({ data: JSON.stringify(body) });
  }
}

type Posted = { url: string; body: Record<string, unknown> };

async function withChat(role: string | null, run: (posted: Posted[], act: (fn: () => unknown) => Promise<void>) => Promise<void>) {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', {
    url: 'http://localhost/chat?mission=m1',
    pretendToBeVisual: true,
  });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  for (const key of [
    'window', 'self', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'Element',
    'Node', 'NodeFilter', 'DocumentFragment', 'MutationObserver', 'CustomEvent', 'Event',
    'HTMLTextAreaElement', 'localStorage', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame',
  ] as const) install(key, dom.window[key]);
  const matchMedia = () => ({
    matches: false,
    addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {},
  });
  install('matchMedia', matchMedia);
  Object.defineProperty(dom.window, 'matchMedia', { value: matchMedia, configurable: true });
  install('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  streams.length = 0;
  install('EventSource', FakeStream);
  install('IS_REACT_ACT_ENVIRONMENT', true);

  const posted: Posted[] = [];
  const MISSION = {
    running: false,
    turn_active: false,
    agent: 'jarvis',
    events: [
      { type: 'user', timestamp: 1, payload: { type: 'user', message: { content: 'Check the build.' } } },
      { type: 'user', timestamp: 2, payload: { type: 'user', message: { content: 'I read along.' }, origin: { kind: 'assistant', from: 'Claudi' } } },
      { type: 'chat_note', timestamp: 3, payload: { type: 'chat_note', message: { role: 'user', content: 'What do you think?' }, to: 'assistant' } },
      { type: 'chat_note', timestamp: 4, payload: { type: 'chat_note', message: { role: 'user', content: 'Looks fine to me.' }, origin: { kind: 'assistant', from: 'Claudi' } } },
    ],
  };
  install('fetch', async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === 'POST') {
      posted.push({ url, body: JSON.parse(init.body ?? '{}') as Record<string, unknown> });
      return Response.json({ ok: true }, { status: 201 });
    }
    if (url.startsWith('/api/ui/agents/jarvis')) {
      return Response.json({ name: 'jarvis', role, project: null, backend: 'claude', model: 'opus' });
    }
    if (url.startsWith('/api/ui/missions?')) {
      return Response.json({ missions: [{ id: 'm1', agent: 'jarvis', started_at: 1, last_event_at: 4, running: false }] });
    }
    if (url === '/api/ui/missions/m1/writing') return Response.json({ left_ms: 0 });
    if (url.startsWith('/api/ui/missions/m1')) return Response.json(MISSION);
    return Response.json({ modules: [], ui: { hidden: [] }, agents: [], missions: [], items: [] });
  });

  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime');
  const { SearchParamsContext, PathnameContext } = await import('next/dist/shared/lib/hooks-client-context.shared-runtime');
  const { WidgetHost } = await import('../components/widget-host/widget-host');
  const { ThemeProvider } = await import('../components/theme-provider');
  const { ChatClient } = await import('../app/chat/chat-client');
  // All props are optional: the cast only restores the ones the component declares.
  const Chat = ChatClient as React.FunctionComponent<{ forcedAgent?: string; forcedMission?: string }>;
  const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
  const root = createRoot(document.getElementById('root')!);
  try {
    await React.act(async () => {
      root.render(
        React.createElement(AppRouterContext.Provider, { value: router as never },
          React.createElement(PathnameContext.Provider, { value: '/chat' },
            React.createElement(SearchParamsContext.Provider, { value: new URLSearchParams('mission=m1') as never },
              React.createElement(ThemeProvider, null,
                React.createElement(WidgetHost, null,
                  React.createElement(Chat, { forcedAgent: 'jarvis', forcedMission: 'm1' })))))),
      );
    });
    const act = async (fn: () => unknown) => { await React.act(async () => { await fn(); }); };
    await run(posted, act);
  } finally {
    await React.act(async () => { root.unmount(); });
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
}

const bubbleWith = (text: string) => Array.from(document.querySelectorAll('.chat-msg'))
  .find((row) => row.querySelector('.chat-bubble')?.textContent?.includes(text));
const tab = (label: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]'))
  .find((el) => el.textContent === label);

test('the lines of the assistant stand under its name, the line to it is marked', async () => {
  await withChat('orchestrator', async () => {
    for (const text of ['I read along.', 'Looks fine to me.']) {
      const row = bubbleWith(text);
      assert.ok(row, text);
      assert.ok(row.textContent?.includes('Claudi'), `${text}: ${row.textContent}`);
      assert.ok(row.querySelector('[data-assistant-avatar]'), 'its own face');
      assert.ok(!row.querySelector('.chat-bubble')!.className.includes('max-w-[85%]'), 'on the agent side');
    }
    const own = bubbleWith('What do you think?');
    assert.ok(own, 'the line to the assistant is drawn');
    assert.ok(own.textContent?.includes('To Claudi'), own.textContent ?? '');
    assert.ok(!own.querySelector('[data-assistant-avatar]'));
    assert.ok(!bubbleWith('Check the build.')?.textContent?.includes('Claudi'));
  });
});

test('written to the assistant, a line goes to the notes route only, and the choice stays', async () => {
  await withChat('orchestrator', async (posted, act) => {
    assert.equal(tab('To jarvis')?.getAttribute('aria-selected'), 'true', 'the General is the default');
    await act(() => {
      tab('To Claudi')!.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
    const field = () => document.querySelector<HTMLTextAreaElement>('[data-composer-dock] textarea')!;
    assert.equal(field().placeholder, 'Message Claudi…');
    await act(() => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), 'Are you there?');
      field().dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(() => {
      document.querySelector<HTMLElement>('button[aria-label="Send to Claudi"]')!.click();
    });
    const sends = posted.filter((p) => /\/(notes|send|steer)$/.test(p.url));
    assert.deepEqual(sends, [{ url: '/api/ui/missions/m1/notes', body: { text: 'Are you there?' } }]);
    assert.equal(field().value, '');
    assert.equal(tab('To Claudi')?.getAttribute('aria-selected'), 'true');
  });
});

test('BUG 2026-12-27: a line that arrives in an ended conversation appears without sending or reopening', async () => {
  await withChat('orchestrator', async (_posted, act) => {
    const global = () => streams.filter((s) => s.url.startsWith('/api/ui/stream') && s.readyState !== 2);
    const chat = () => streams.filter((s) => s.url.includes('/missions/m1/stream') && s.readyState !== 2);
    assert.equal(chat().length, 0, 'an ended conversation holds no stream of its own');
    const named = (missionId: string) => act(() => { for (const s of global()) s.emit('chat_note', { kind: 'chat_note', missionId }); });
    await named('another');
    assert.equal(chat().length, 0, 'a line elsewhere is not for this window');
    await named('m1');
    assert.equal(chat().length, 1);
    await act(async () => {
      chat()[0]!.emit('event', {
        kind: 'event', missionId: 'm1', type: 'chat_note', timestamp: 5, id: 5,
        payload: { type: 'chat_note', message: { role: 'user', content: 'Here is the answer.' }, origin: { kind: 'assistant', from: 'Claudi' } },
      });
      await new Promise((done) => setTimeout(done, 50));
    });
    assert.ok(bubbleWith('Here is the answer.'));
    await named('m1');
    assert.equal(chat().length, 1, 'an open stream is left alone');
  });
});

test('the thread says the assistant is writing, in an ended conversation too, until it stops', async () => {
  await withChat('orchestrator', async (_posted, act) => {
    const row = () => document.querySelector('[data-assistant-writing]');
    const say = (missionId: string, leftMs: number) => act(() => {
      for (const s of streams.filter((x) => x.url.startsWith('/api/ui/stream') && x.readyState !== 2)) {
        s.emit('assistant_writing', { kind: 'assistant_writing', missionId, leftMs });
      }
    });
    assert.equal(row(), null);
    await say('another', 60_000);
    assert.equal(row(), null, 'another conversation');
    await say('m1', 60_000);
    assert.ok(row()?.textContent?.includes('Claudi is writing'), row()?.textContent ?? 'nothing drawn');
    await say('m1', 0);
    assert.equal(row(), null);
    await say('m1', 1500);
    assert.ok(row());
    await act(() => new Promise((done) => setTimeout(done, 1600)));
    assert.equal(row(), null, 'it lapses without a word from the daemon');
  });
});

test('another agent has no switch', async () => {
  await withChat(null, async () => {
    assert.ok(document.querySelector('[data-composer-dock] textarea'));
    assert.equal(tab('To Claudi'), undefined);
  });
});
