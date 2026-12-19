/**
 * A chat left or switched while a conversation is still loading, seen from
 * the thread: a chat gone never opens a stream for the read that comes back
 * after it, and a message typed while the rail switches conversation never
 * starts a conversation of its own nor lands in the one left, even when that
 * conversation fails to load or never does.
 */
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { forgetAllChatMissions } from './chat-mission-cache';
import { announceBrowserAnnotationsPosted } from './browser-panel-bus';

afterEach(() => forgetAllChatMissions());

const ev = (id: number, type: string, payload: Record<string, unknown>) => ({ id, type, timestamp: id * 10, payload });
const userSays = (id: number, text: string) => ev(id, 'user', { type: 'user', message: { content: text } });
const agentSays = (id: number, text: string) => ev(id, 'assistant', { type: 'assistant', message: { content: [{ type: 'text', text }] } });

/** A mission's page: it names its agent, as the daemon's does (the chat sends only once it knows who answers). */
const page = (mission: string, extra: Record<string, unknown> = {}) => ({
  running: false,
  turn_active: false,
  agent_name: 'sable',
  has_more: false,
  oldest_event_id: 1,
  events: [userSays(1, `question of ${mission}`), agentSays(2, `answer of ${mission}`)],
  ...extra,
});

const LIST = {
  missions: [
    { id: 'm1', agent: 'sable', mission: 'first', status: 'done', title: 'First topic', started_at: 2, ended_at: null, last_event_at: 20, running: false },
    { id: 'm2', agent: 'sable', mission: 'second', status: 'done', title: 'Second topic', started_at: 1, ended_at: null, last_event_at: 10, running: false },
  ],
};

type Reply = Response | Promise<Response>;

/** The chat's delay before a conversation that does not load counts as failed. */
const LOAD_TIMEOUT_MS = 30_000;

/**
 * The chat page on `?agent=sable&mission=m1`, the rail beside it, or a compact
 * chat pinned on m1 (`compact`). `answer` gives each mission read its reply.
 */
async function chatDom(options: { compact: boolean }) {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/chat?agent=sable&mission=m1', pretendToBeVisual: true });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  for (const key of [
    'window', 'self', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'Element',
    'Node', 'NodeFilter', 'DocumentFragment', 'MutationObserver', 'CustomEvent', 'Event',
    'localStorage', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame',
  ] as const) install(key, dom.window[key]);
  install('CSS', { escape: (value: string) => value });
  const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  install('matchMedia', matchMedia);
  Object.defineProperty(dom.window, 'matchMedia', { value: matchMedia, configurable: true });
  install('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  // A desktop window: the columns float beside the thread, the rail among them.
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value() { return { width: 1600, height: 900, top: 0, left: 0, right: 1600, bottom: 900, x: 0, y: 0 }; },
  });
  /** Mission streams opened, by mission id. */
  const streams: string[] = [];
  /** Each stream opened, which a test can make speak while it is open. */
  const sources: Array<{ mission: string; emit: (kind: string, data: unknown) => void }> = [];
  install('EventSource', class {
    private readonly handlers = new Map<string, Array<(event: { data: string }) => void>>();
    private closed = false;
    constructor(url: string) {
      const mission = /^\/api\/ui\/missions\/([^/?]+)\/stream/.exec(url);
      if (mission?.[1]) streams.push(mission[1]);
      sources.push({
        mission: mission?.[1] ?? '',
        emit: (kind, data) => {
          if (this.closed) return;
          for (const handler of this.handlers.get(kind) ?? []) handler({ data: JSON.stringify(data) });
        },
      });
    }
    close() { this.closed = true; }
    addEventListener(kind: string, handler: (event: { data: string }) => void) {
      this.handlers.set(kind, [...(this.handlers.get(kind) ?? []), handler]);
    }
    removeEventListener() {}
  });
  // The chat's load delay is held here and run when a test says so.
  const loadDelays: Array<() => void> = [];
  const realSetTimeout = globalThis.setTimeout;
  install('setTimeout', ((run: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === LOAD_TIMEOUT_MS) {
      loadDelays.push(run);
      return realSetTimeout(() => {}, 0);
    }
    return realSetTimeout(run, ms, ...rest);
  }) as typeof setTimeout);
  install('IS_REACT_ACT_ENVIRONMENT', true);
  // The watchdog's 5 s round never fires here.
  const realSetInterval = dom.window.setInterval.bind(dom.window);
  (dom.window as unknown as { setInterval: unknown }).setInterval = (run: () => void, ms: number) =>
    (ms === 5_000 ? 0 : realSetInterval(run, ms));

  /** What each mission read answers; set by each test. */
  let answer: (mission: string) => Reply = (mission) => Response.json(page(mission));
  /** Writes the chat sent: `spawn` for a new conversation, else the mission written to. */
  const writes: Array<{ to: string; input: string }> = [];
  /** Mission reads the chat gave up on, by mission id. */
  const aborted: string[] = [];
  install('fetch', async (url: string, init?: { method?: string; body?: string; signal?: AbortSignal }) => {
    if (url.startsWith('/api/ui/missions?')) return Response.json(LIST);
    if (url === '/api/ui/missions' && init?.method === 'POST') {
      writes.push({ to: 'spawn', input: String(JSON.parse(init.body ?? '{}').input) });
      return Response.json({ mission_id: 'm-new' });
    }
    const send = /^\/api\/ui\/missions\/([^/?]+)\/send$/.exec(url);
    if (send?.[1]) {
      writes.push({ to: send[1], input: String(JSON.parse(init?.body ?? '{}').input).trim() });
      return Response.json({ ok: true });
    }
    if (url.includes('view=status')) return Response.json({ turn_active: false, turn_preparing: false });
    const read = /^\/api\/ui\/missions\/([^/?]+)\?/.exec(url);
    if (read?.[1]) {
      const mission = read[1];
      const reply = answer(mission);
      const signal = init?.signal;
      if (!signal) return reply;
      // As a real read: an abort rejects it, answered or not.
      return new Promise<Response>((resolve, reject) => {
        const abort = () => {
          aborted.push(mission);
          reject(signal.reason);
        };
        if (signal.aborted) abort();
        signal.addEventListener('abort', abort, { once: true });
        Promise.resolve(reply)
          .then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', abort));
      });
    }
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
  const Chat = ChatClient as React.FunctionComponent<{ forcedMission?: string; compact?: boolean }>;
  const { getLocale, setLocale } = await import('./i18n');
  const locale = getLocale();
  setLocale('en');
  const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
  const settle = async () => {
    for (let i = 0; i < 5; i++) await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  };
  let root: ReturnType<typeof createRoot> | null = null;
  const mount = async () => {
    root = createRoot(document.getElementById('root')!);
    const mounted = root;
    const props = options.compact ? { forcedMission: 'm1', compact: true } : {};
    await React.act(async () => {
      mounted.render(
        React.createElement(AppRouterContext.Provider, { value: router as never },
          React.createElement(PathnameContext.Provider, { value: '/chat' },
            React.createElement(SearchParamsContext.Provider, { value: new URLSearchParams('agent=sable&mission=m1') as never },
              React.createElement(ThemeProvider, null,
                React.createElement(WidgetHost, null, React.createElement(Chat, props)))))),
      );
    });
  };
  const unmount = async () => {
    const mounted = root;
    root = null;
    if (mounted) await React.act(async () => { mounted.unmount(); });
  };
  return {
    streams,
    sources,
    writes,
    aborted,
    settle,
    /** The load delay runs out for every conversation read still pending. */
    async expireLoads() {
      const due = loadDelays.splice(0);
      await React.act(async () => { for (const run of due) run(); });
    },
    draft: () => document.querySelector('textarea')?.value ?? '',
    /** Runs `act`, then lets `ms` pass: the streamed text is drawn frame by frame. */
    async during(ms: number, act: () => void) {
      await React.act(async () => {
        act();
        await new Promise((resolve) => setTimeout(resolve, ms));
      });
    },
    /** Waits, a frame at a time, until `seen` holds or `ms` have passed. */
    async until(seen: () => boolean, ms: number) {
      for (const end = Date.now() + ms; !seen() && Date.now() < end;) {
        await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 16)); });
      }
    },
    /** "New conversation", from the composer's header. */
    async newConversation() {
      const button = document.querySelector<HTMLButtonElement>('button[aria-label="New conversation"]');
      assert.ok(button, 'the New conversation button is there');
      await React.act(async () => { button.click(); });
    },
    mount,
    unmount,
    answer: (next: (mission: string) => Reply) => { answer = next; },
    text: () => document.body.textContent ?? '',
    /**
     * Opens `mission` in the same chat without touching the address: what a
     * click in the rail does (`pickMission` → `bindMission`). The rail's
     * columns are not laid out under jsdom, so the switch goes through the
     * other caller of the same bind, a conversation adopted from the browser.
     */
    async pick(mission: string) {
      await React.act(async () => { announceBrowserAnnotationsPosted({ agent: 'sable', missionId: mission }); });
    },
    /** A long paste, which the composer keeps as a chip beside the text until the message is sent. */
    async pasteLong() {
      const box = document.querySelector('textarea');
      assert.ok(box, 'the composer is there');
      const event = new dom.window.Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { items: [], getData: () => 'long paste line\n'.repeat(200) } });
      await React.act(async () => { box.dispatchEvent(event); });
    },
    /** What the person types, without sending it. */
    async write(text: string) {
      const box = document.querySelector('textarea');
      assert.ok(box, 'the composer is there');
      const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!;
      await React.act(async () => {
        setValue.call(box, text);
        box.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      });
    },
    /** What the person types, then Ctrl+Enter. */
    async type(text: string) {
      await this.write(text);
      const box = document.querySelector('textarea');
      assert.ok(box, 'the composer is there');
      await React.act(async () => {
        box.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
      });
    },
    async close() {
      await unmount();
      setLocale(locale);
      dom.window.close();
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

test('a chat left while its conversation loads never opens a stream for it', async () => {
  const chat = await chatDom({ compact: true });
  try {
    let release: (response: Response) => void = () => {};
    chat.answer(() => new Promise<Response>((resolve) => { release = resolve; }));
    await chat.mount();
    await chat.settle();
    await chat.unmount();
    // The mission runs: a chat still on screen would follow it live.
    release(Response.json(page('m1', { running: true, turn_active: true })));
    await chat.settle();
    assert.deepEqual(chat.streams, [], 'no stream opened after leaving');
  } finally {
    await chat.close();
  }
});

test('a chat still on screen opens the stream of a running conversation', async () => {
  const chat = await chatDom({ compact: true });
  try {
    chat.answer((mission) => Response.json(page(mission, { running: true })));
    await chat.mount();
    await chat.settle();
    assert.deepEqual(chat.streams, ['m1']);
  } finally {
    await chat.close();
  }
});

test('a message sent while the rail switches conversation goes to the one opened', async () => {
  const chat = await chatDom({ compact: false });
  try {
    await chat.mount();
    await chat.settle();
    assert.match(chat.text(), /answer of m1/);
    let release: (response: Response) => void = () => {};
    chat.answer((mission) => (mission === 'm2'
      ? new Promise<Response>((resolve) => { release = resolve; })
      : Response.json(page(mission))));
    await chat.pick('m2');
    await chat.type('typed during the switch');
    await chat.settle();
    assert.deepEqual(chat.writes, [], 'neither a new conversation nor the one left');

    release(Response.json(page('m2')));
    await chat.settle();
    assert.match(chat.text(), /answer of m2/);
    assert.match(document.querySelector('textarea')?.value ?? '', /typed during the switch/, 'the draft waits in the field');
    await chat.type('typed during the switch');
    await chat.settle();
    assert.deepEqual(chat.writes, [{ to: 'm2', input: 'typed during the switch' }]);
  } finally {
    await chat.close();
  }
});

const failures: Array<[string, () => Reply]> = [
  ['refused by the daemon', () => new Response('boom', { status: 500 })],
  ['lost on the network', () => Promise.reject(new TypeError('Failed to fetch'))],
];
for (const [how, failure] of failures) {
  test(`a conversation whose load is ${how} keeps the message, and picking it again sends it there`, async () => {
    const chat = await chatDom({ compact: false });
    try {
      await chat.mount();
      await chat.settle();
      chat.answer((mission) => (mission === 'm2' ? failure() : Response.json(page(mission))));
      await chat.pick('m2');
      await chat.settle();
      await chat.type('hello after a failed load');
      await chat.settle();
      assert.deepEqual(chat.writes, [], 'no new conversation behind the one on screen');
      assert.match(chat.draft(), /hello after a failed load/, 'the draft is kept');

      chat.answer((mission) => Response.json(page(mission)));
      await chat.pick('m2');
      await chat.settle();
      assert.match(chat.text(), /answer of m2/);
      await chat.type('hello after a failed load');
      await chat.settle();
      assert.deepEqual(chat.writes, [{ to: 'm2', input: 'hello after a failed load' }]);
    } finally {
      await chat.close();
    }
  });
}

test('a conversation that never loads stops holding the message after the delay, and picking it again sends it there', async () => {
  const chat = await chatDom({ compact: false });
  try {
    await chat.mount();
    await chat.settle();
    chat.answer((mission) => (mission === 'm2' ? new Promise<Response>(() => {}) : Response.json(page(mission))));
    await chat.pick('m2');
    await chat.type('stuck draft');
    await chat.settle();
    assert.deepEqual(chat.writes, [], 'held while it loads');
    assert.deepEqual(chat.aborted, []);

    await chat.expireLoads();
    await chat.settle();
    assert.deepEqual(chat.aborted, ['m2'], 'the load is given up past the delay');
    await chat.type('stuck draft');
    await chat.settle();
    assert.deepEqual(chat.writes, [], 'past the delay, still no new conversation behind it');
    assert.match(chat.draft(), /stuck draft/, 'the draft is kept');

    chat.answer((mission) => Response.json(page(mission)));
    await chat.pick('m2');
    await chat.settle();
    assert.match(chat.text(), /answer of m2/);
    await chat.type('stuck draft');
    await chat.settle();
    assert.deepEqual(chat.writes, [{ to: 'm2', input: 'stuck draft' }]);
  } finally {
    await chat.close();
  }
});

test('"New conversation" after a failed load starts one at once', async () => {
  const chat = await chatDom({ compact: false });
  try {
    await chat.mount();
    await chat.settle();
    chat.answer((mission) => (mission === 'm2' ? new Response('boom', { status: 500 }) : Response.json(page(mission))));
    await chat.pick('m2');
    await chat.settle();
    await chat.newConversation();
    await chat.settle();
    await chat.type('a fresh start');
    await chat.settle();
    assert.deepEqual(chat.writes, [{ to: 'spawn', input: 'a fresh start' }]);
  } finally {
    await chat.close();
  }
});

test('switching away and back quickly: the overtaken load never shows, and the message goes to the one reopened', async () => {
  const chat = await chatDom({ compact: false });
  try {
    await chat.mount();
    await chat.settle();
    const pending = new Map<string, (response: Response) => void>();
    chat.answer((mission) => new Promise<Response>((resolve) => { pending.set(mission, resolve); }));
    await chat.pick('m2');
    await chat.pick('m1');
    // The overtaken read ends first: the newest is still loading.
    pending.get('m2')?.(Response.json(page('m2')));
    await chat.settle();
    await chat.type('typed while m1 reloads');
    await chat.settle();
    assert.deepEqual(chat.writes, [], 'held until the newest load ends');

    pending.get('m1')?.(Response.json(page('m1')));
    await chat.settle();
    assert.doesNotMatch(chat.text(), /answer of m2/);
    assert.match(chat.text(), /answer of m1/);
    await chat.type('typed while m1 reloads');
    await chat.settle();
    assert.deepEqual(chat.writes, [{ to: 'm1', input: 'typed while m1 reloads' }]);
  } finally {
    await chat.close();
  }
});

test('a draft written before a switch is back when its conversation is reopened', async () => {
  const chat = await chatDom({ compact: false });
  try {
    await chat.mount();
    await chat.settle();
    await chat.write('an unsent thought');
    await chat.settle();
    await chat.pick('m2');
    await chat.settle();
    await chat.pick('m1');
    await chat.settle();
    assert.match(chat.draft(), /an unsent thought/);
    assert.deepEqual(chat.writes, []);
  } finally {
    await chat.close();
  }
});

test('switching while an answer is being written leaves none of it in the conversation opened', async () => {
  const chat = await chatDom({ compact: false });
  try {
    chat.answer((mission) => Response.json(page(mission, { running: mission === 'm1', turn_active: mission === 'm1' })));
    await chat.mount();
    await chat.settle();
    const stream = chat.sources.find((source) => source.mission === 'm1');
    assert.ok(stream, 'the running conversation is followed');
    await chat.during(0, () => {
      stream.emit('event_delta', { type: 'assistant_delta', missionId: 'm1', payload: { text: 'Half-written by Indigo', mode: 'append' } });
    });
    await chat.until(() => /Half-written by Indigo/.test(chat.text()), 3_000);
    assert.match(chat.text(), /Half-written by Indigo/, 'the answer shows while it is written');

    await chat.pick('m2');
    await chat.settle();
    await chat.during(300, () => {});
    assert.match(chat.text(), /answer of m2/);
    assert.doesNotMatch(chat.text(), /Half-written by Indigo/);
  } finally {
    await chat.close();
  }
});

test('attachments not sent yet stay with their conversation: not carried into another, back when it is reopened', async () => {
  const chat = await chatDom({ compact: false });
  try {
    await chat.mount();
    await chat.settle();
    await chat.pasteLong();
    await chat.settle();
    assert.match(chat.text(), /Pasted/, 'attached in m1');
    await chat.pick('m2');
    await chat.settle();
    assert.match(chat.text(), /answer of m2/);
    assert.doesNotMatch(chat.text(), /Pasted/, 'not carried into m2');
    await chat.pick('m1');
    await chat.settle();
    assert.match(chat.text(), /answer of m1/);
    assert.match(chat.text(), /Pasted/, 'back in m1');
  } finally {
    await chat.close();
  }
});
