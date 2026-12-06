import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

type FakeMessage = { data: { key: string | null; origin?: string } };

type FakeChannel = {
  onmessage: ((event: FakeMessage) => void) | null;
  postMessage: (data: { key: string | null; origin?: string }) => void;
  close: () => void;
};

/** Minimal BroadcastChannel so the announce reaches another subscriber in jsdom. */
function installFakeBroadcastChannel(g: Record<string, unknown>): () => void {
  const rooms = new Map<string, Set<FakeChannel>>();
  class FakeBroadcastChannel implements FakeChannel {
    name: string;
    onmessage: ((event: FakeMessage) => void) | null = null;
    constructor(name: string) {
      this.name = name;
      if (!rooms.has(name)) rooms.set(name, new Set());
      rooms.get(name)!.add(this);
    }
    postMessage(data: { key: string | null; origin?: string }): void {
      for (const peer of rooms.get(this.name) ?? []) {
        if (peer === this || !peer.onmessage) continue;
        peer.onmessage({ data });
      }
    }
    close(): void {
      rooms.get(this.name)?.delete(this);
    }
  }
  const prev = g.BroadcastChannel;
  g.BroadcastChannel = FakeBroadcastChannel;
  return () => {
    if (prev === undefined) delete g.BroadcastChannel;
    else g.BroadcastChannel = prev;
  };
}

function withWindow(): () => void {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const g = globalThis as unknown as Record<string, unknown>;
  const prev = {
    window: g.window,
    document: g.document,
    Event: g.Event,
    CustomEvent: g.CustomEvent,
    BroadcastChannel: g.BroadcastChannel,
  };
  g.window = dom.window;
  g.document = dom.window.document;
  g.Event = dom.window.Event;
  g.CustomEvent = dom.window.CustomEvent;
  const restoreChannel = installFakeBroadcastChannel(g);
  (dom.window as unknown as { BroadcastChannel: unknown }).BroadcastChannel = g.BroadcastChannel;
  return () => {
    restoreChannel();
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete g[key];
      else g[key] = value;
    }
    dom.window.close();
  };
}

test('announceSettingsChanged reaches a same-document listener with its key', async () => {
  const restore = withWindow();
  try {
    const { announceSettingsChanged, onSettingsChanged } = await import('./settings-changed');
    const seen: Array<string | null> = [];
    const stop = onSettingsChanged((key) => { seen.push(key); });
    announceSettingsChanged('TIMON_GENERAL_CONTEXT_WINDOW_TOKENS');
    announceSettingsChanged();
    assert.deepEqual(seen, ['TIMON_GENERAL_CONTEXT_WINDOW_TOKENS', null]);
    stop();
    announceSettingsChanged('OTHER');
    assert.deepEqual(seen, ['TIMON_GENERAL_CONTEXT_WINDOW_TOKENS', null], 'unsubscribe stops further calls');
  } finally {
    restore();
  }
});

test('a BroadcastChannel post from another tab reaches onSettingsChanged', async () => {
  const restore = withWindow();
  try {
    const { onSettingsChanged } = await import('./settings-changed');
    const Channel = (globalThis as unknown as { BroadcastChannel: new (name: string) => FakeChannel }).BroadcastChannel;
    const seen: Array<string | null> = [];
    const stop = onSettingsChanged((key) => { seen.push(key); });
    // Another tab: different origin id on the same channel name.
    const otherTab = new Channel('timon-settings');
    otherTab.postMessage({ key: 'TIMON_GENERAL_HANDOFF_THRESHOLD_PCT', origin: 'other-tab' });
    assert.deepEqual(seen, ['TIMON_GENERAL_HANDOFF_THRESHOLD_PCT']);
    otherTab.close();
    stop();
  } finally {
    restore();
  }
});
