/**
 * The General's voice hook in a real React tree (p13s7codex2 H1/M5/M6): the
 * transport runs against a fake peer and microphone, so the tests see what the
 * microphone track and the data channel would do.
 */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import type { DeliverResult, VoiceUtterance } from './general-voice';

class FakeTrack {
  enabled = true;
  stopped = false;
  stop(): void { this.stopped = true; }
}

class FakeChannel {
  readyState = 'open';
  sent: Record<string, unknown>[] = [];
  private listeners: Record<string, ((ev: { data: unknown }) => void)[]> = {};
  addEventListener(type: string, fn: (ev: { data: unknown }) => void): void { (this.listeners[type] ||= []).push(fn); }
  send(raw: string): void { this.sent.push(JSON.parse(raw) as Record<string, unknown>); }
  close(): void { this.readyState = 'closed'; }
  emit(event: Record<string, unknown>): void {
    for (const fn of this.listeners.message ?? []) fn({ data: JSON.stringify(event) });
  }
}

type Options = { synth?: boolean };

async function mount(ctx: TestContext, opts: Options = {}) {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/general', pretendToBeVisual: true });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    if (!saved.has(key)) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  const track = new FakeTrack();
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  let channel: FakeChannel | null = null;
  class FakePeer {
    iceGatheringState = 'complete';
    localDescription = { sdp: 'offer' };
    addEventListener(): void {}
    removeEventListener(): void {}
    addTrack(): void {}
    createDataChannel(): FakeChannel { channel = new FakeChannel(); return channel; }
    async createOffer(): Promise<object> { return {}; }
    async setLocalDescription(): Promise<void> {}
    async setRemoteDescription(): Promise<void> {}
    close(): void {}
  }
  Object.defineProperty(dom.window.navigator, 'mediaDevices', { value: { getUserMedia: async () => stream }, configurable: true });
  install('self', dom.window);
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'MutationObserver', 'getComputedStyle']) {
    install(key, key === 'window' ? dom.window : Reflect.get(dom.window, key));
  }
  install('IS_REACT_ACT_ENVIRONMENT', true);
  install('RTCPeerConnection', FakePeer);
  install('fetch', async () => new Response(JSON.stringify({ sdp: 'answer' }), { status: 200, headers: { 'content-type': 'application/json' } }));
  const spoken: { text: string; onend?: () => void }[] = [];
  if (opts.synth) {
    class Utterance { text: string; lang = ''; onend?: () => void; onerror?: () => void; constructor(text: string) { this.text = text; } }
    install('SpeechSynthesisUtterance', Utterance);
    Object.defineProperty(dom.window, 'speechSynthesis', {
      value: { speak: (u: Utterance) => spoken.push(u), cancel: () => undefined }, configurable: true,
    });
  }
  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { setLocale } = await import('@/lib/i18n');
  setLocale('en');
  const { useGeneralVoice } = await import('./use-general-voice');

  const delivered: VoiceUtterance[] = [];
  const shown: VoiceUtterance[] = [];
  let voice: ReturnType<typeof useGeneralVoice> | null = null;
  function Probe({ enabled }: { enabled: boolean }) {
    voice = useGeneralVoice({
      deliver: async (u): Promise<DeliverResult> => { delivered.push(u); return 'ack'; },
      onUtterance: (u) => shown.push(u),
      enabled,
    });
    return null;
  }
  const root = createRoot(dom.window.document.getElementById('root')!);
  const act = (fn: () => void | Promise<void>) => React.act(async () => { await fn(); });
  let mounted = true;
  ctx.after(async () => {
    if (mounted) await act(() => root.unmount());
    dom.window.close();
    for (const [key, d] of saved) { if (d) Object.defineProperty(globalThis, key, d); else Reflect.deleteProperty(globalThis, key); }
  });
  const flush = () => act(async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0)); });
  const render = async (enabled = true) => { await act(() => { root.render(React.createElement(Probe, { enabled })); }); await flush(); };
  await render();
  return {
    track, delivered, shown, spoken, flush, render,
    get voice() { return voice!; },
    get channel() { return channel!; },
    /** One data channel event, inside React's act. */
    emit: (event: Record<string, unknown>) => act(() => { channel!.emit(event); }),
    act,
    async start() {
      await act(() => voice!.start());
      await flush();
      await act(() => { channel!.emit({ type: 'session.started' }); });
      await flush();
    },
    async unmount() { mounted = false; await act(() => root.unmount()); },
  };
}

const heard = (delta: string) => ({ type: 'session.input_transcript.delta', delta });

test('p13s7codex2 H1: switching the voice off (off notice, hidden chat) ends the session and frees the microphone', async (t) => {
  const w = await mount(t);
  await w.start();
  assert.equal(w.voice.state, 'live');
  assert.equal(w.track.stopped, false);
  await w.render(false);
  assert.equal(w.track.stopped, true, 'the microphone is released (wrong: the hook keeps running without a Stop button)');
  assert.equal(w.voice.state, 'idle');
  await w.act(() => w.voice.start());
  await w.flush();
  assert.equal(w.voice.state, 'idle', 'no new session while disabled');
});

test('p13s7codex2 H1: leaving the page releases the microphone', async (t) => {
  const w = await mount(t);
  await w.start();
  await w.unmount();
  assert.equal(w.track.stopped, true);
});

test('p13s7codex2 M5: Stop mutes at once; words heard after Stop are dropped', async (t) => {
  const w = await mount(t);
  await w.start();
  await w.emit(heard('Plan the login page.'));
  await w.flush();
  await w.act(() => w.voice.stop());
  await w.flush();
  assert.equal(w.track.enabled, false, 'the microphone is muted on the click, not on session.closed');
  assert.deepEqual(w.delivered.map((u) => u.text), ['Plan the login page.'], 'what was said before Stop goes out');
  await w.emit(heard('oops, never mind'));
  await w.emit({ type: 'session.closed' });
  await w.flush();
  assert.deepEqual(w.delivered.map((u) => u.text), ['Plan the login page.'], 'a remark after Stop is no new message');
  assert.equal(w.shown.length, 1);
});

test('p13s7codex2 M5: stopping while the device reads does not switch the microphone back on', async (t) => {
  const w = await mount(t, { synth: true });
  await w.start();
  await w.act(() => w.voice.readBrief({ planId: 'p1', version: 1, spoken: 'Pick a library.' }));
  await w.flush();
  assert.equal(w.spoken.length > 0, true, 'the brief is being read');
  assert.equal(w.track.enabled, false, 'muted while reading');
  await w.act(() => w.voice.stop());
  await w.flush();
  assert.equal(w.track.enabled, false, 'reader.stop() must not unmute after Stop');
});

test('p13s7codex2 M6: without speech synthesis the text fallback is shown from the start', async (t) => {
  const none = await mount(t);
  assert.equal(none.voice.canRead, false, 'no speechSynthesis: canRead is false before any error');
});

test('p13s7codex2 M6: with speech synthesis canRead stays true', async (t) => {
  const w = await mount(t, { synth: true });
  assert.equal(w.voice.canRead, true);
});
