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

type Options = { synth?: boolean; personId?: string | null; session?: Record<string, string>; provider?: 'gemini' | 'gpt-live' };

/** The Live WebSocket, as far as the transport uses it. */
class FakeSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static last: FakeSocket | null = null;
  readyState = 0;
  binaryType = 'blob';
  sent: Record<string, unknown>[] = [];
  readonly url: string;
  private listeners: Record<string, ((ev: Record<string, unknown>) => void)[]> = {};
  constructor(url: string) {
    this.url = url;
    FakeSocket.last = this;
    setTimeout(() => { this.readyState = 1; this.fire('open', {}); }, 0);
  }
  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void { (this.listeners[type] ||= []).push(fn); }
  send(raw: string): void { this.sent.push(JSON.parse(raw) as Record<string, unknown>); }
  close(): void { this.readyState = 3; }
  /** One server frame, binary as Google sends them. */
  server(message: Record<string, unknown>): void {
    this.fire('message', { data: new TextEncoder().encode(JSON.stringify(message)).buffer });
  }
  private fire(type: string, ev: Record<string, unknown>): void { for (const fn of this.listeners[type] ?? []) fn(ev); }
}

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
  install('WebSocket', FakeSocket);
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  install('fetch', async (url: string, init?: RequestInit) => {
    requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {} });
    const answer = String(url).includes('gemini-live') ? { token: 'auth_tokens/t1', model: 'gemini-3.8-live', setup: { model: 'models/gemini-3.8-live' } } : { sdp: 'answer' };
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const spoken: { text: string; onend?: () => void }[] = [];
  if (opts.synth) {
    class Utterance { text: string; lang = ''; onend?: () => void; onerror?: () => void; constructor(text: string) { this.text = text; } }
    install('SpeechSynthesisUtterance', Utterance);
    Object.defineProperty(dom.window, 'speechSynthesis', {
      value: { speak: (u: Utterance) => spoken.push(u), cancel: () => undefined }, configurable: true,
    });
  }
  for (const [key, value] of Object.entries(opts.session ?? {})) dom.window.sessionStorage.setItem(key, value);
  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { setLocale } = await import('@/lib/i18n');
  setLocale('en');
  const { useGeneralVoice } = await import('./use-general-voice');

  const delivered: VoiceUtterance[] = [];
  const deliveredFor: (string | null)[] = [];
  const shown: VoiceUtterance[] = [];
  let voice: ReturnType<typeof useGeneralVoice> | null = null;
  function Probe({ enabled, personId }: { enabled: boolean; personId: string | null }) {
    voice = useGeneralVoice({
      deliver: async (u, person): Promise<DeliverResult> => { delivered.push(u); deliveredFor.push(person); return 'ack'; },
      onUtterance: (u) => shown.push(u),
      enabled,
      personId,
      provider: opts.provider ?? 'gpt-live',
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
  let person: string | null = opts.personId === undefined ? 'p1' : opts.personId;
  const render = async (enabled = true, personId: string | null = person) => {
    person = personId;
    await act(() => { root.render(React.createElement(Probe, { enabled, personId })); });
    await flush();
  };
  await render();
  return {
    track, delivered, deliveredFor, shown, spoken, flush, render, requests, storage: dom.window.sessionStorage,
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
  assert.equal(w.voice.state, 'live', w.voice.error);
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

const pendingOf = (key: string, text: string) => JSON.stringify({ v: 1, open: null, outbox: [{ key, text, at: 1 }] });

test('p13s7codex3 H1: the outbox is kept per person and sent only after the state named that person', async (t) => {
  const { voiceStorageKey } = await import('./general-voice');
  const alice = voiceStorageKey('alice')!;
  const w = await mount(t, {
    personId: null,
    session: { [alice]: pendingOf('voice-a1', 'Alice asks for the budget.'), 'timon.general.voice.v1': pendingOf('voice-x', 'whose?') },
  });
  assert.equal(w.delivered.length, 0, 'nothing goes out before /api/general/state named the person (wrong: restored on mount)');
  assert.equal(w.shown.length, 0);
  await w.render(true, 'bob');
  assert.deepEqual(w.delivered.map((u) => u.text), [], "wrong: Alice's words go out under Bob's session");
  assert.deepEqual(w.shown, [], "Alice's words are not shown to Bob");
  assert.equal(w.storage.getItem('timon.general.voice.v1'), null, 'the old shared outbox has no known owner: dropped, never sent');
  assert.notEqual(w.storage.getItem(alice), null, "Alice's outbox stays for Alice");
  await w.render(true, 'alice');
  assert.deepEqual(w.delivered.map((u) => u.text), ['Alice asks for the budget.'], 'Alice gets her own words back');
  assert.deepEqual(w.deliveredFor, ['alice'], 'delivered for the person it was spoken by');
  assert.equal(w.storage.getItem(alice), null, 'acknowledged: gone from her outbox');
});

test('p13s7codex3 H2: a person switch ends the session; what the old person said stays theirs', async (t) => {
  const { voiceStorageKey } = await import('./general-voice');
  const w = await mount(t, { personId: 'alice' });
  await w.start();
  await w.emit(heard('Alice is talking'));
  await w.render(true, 'bob');
  assert.equal(w.voice.state, 'idle', 'the session of the previous person ends');
  assert.equal(w.track.stopped, true);
  assert.deepEqual(w.delivered, [], "wrong: Alice's open utterance is sent under Bob's session");
  assert.deepEqual(w.shown, [], "and not shown in Bob's chat");
  assert.match(w.storage.getItem(voiceStorageKey('alice')!) ?? '', /Alice is talking/, 'kept in her own outbox');
  assert.equal(w.voice.pending, 0, "Bob's outbox view starts empty");
});

test("Gemini: the General's answer is read by Gemini's voice, not the device, and the token asks for the General's setup", async (t) => {
  const { GEMINI_SPEAK_MARKER } = await import('./gemini-session');
  const w = await mount(t, { provider: 'gemini', synth: true });
  // Not awaited: connect() waits for the setup to complete.
  await w.act(() => { void w.voice.start(); });
  await w.flush();
  const socket = FakeSocket.last!;
  assert.match(socket.url, /BidiGenerateContentConstrained\?access_token=auth_tokens%2Ft1$/);
  assert.deepEqual(socket.sent[0], { setup: { model: 'models/gemini-3.8-live' } });
  const token = w.requests.find((r) => r.url.includes('/api/ui/gemini-live/token'))!;
  assert.equal(token.body.mode, 'general');
  assert.equal('instructions' in token.body, false);
  await w.act(() => { socket.server({ setupComplete: {} }); });
  await w.flush();
  assert.equal(w.voice.state, 'live', w.voice.error);

  await w.act(() => { w.voice.readAnswer('k1', 'Der Plan steht.'); });
  const said = socket.sent.map((m) => (m as { realtimeInput?: { text?: string } }).realtimeInput?.text).filter(Boolean);
  assert.equal(said.length, 1);
  assert.ok(said[0]!.startsWith(GEMINI_SPEAK_MARKER) && said[0]!.endsWith('\nDer Plan steht.'));
  assert.deepEqual(w.spoken, [], 'the device voice stays silent while Gemini reads');
  assert.equal(w.track.enabled, false, 'the microphone pauses while Gemini reads');
  // A server transcript of the person reaches the General as before.
  await w.act(() => { w.voice.stopReading(); });
  await w.act(() => { socket.server({ serverContent: { inputTranscription: { text: 'Danke' } } }); });
  await w.flush();
  assert.equal(w.voice.hearing, 'Danke');
});

test('Gemini: without an open session the device reads instead', async (t) => {
  const w = await mount(t, { provider: 'gemini', synth: true });
  // Not awaited: connect() waits for the setup to complete.
  await w.act(() => { void w.voice.start(); });
  await w.flush();
  // The socket never completes its setup: Gemini cannot speak yet.
  await w.act(() => { w.voice.readAnswer('k2', 'Hallo.'); });
  assert.deepEqual(w.spoken.map((u) => u.text), ['Hallo.']);
});

test('Gemini: Stop closes the socket and the session ends', async (t) => {
  const w = await mount(t, { provider: 'gemini' });
  await w.act(() => { void w.voice.start(); });
  await w.flush();
  const socket = FakeSocket.last!;
  await w.act(() => { socket.server({ setupComplete: {} }); });
  await w.flush();
  await w.act(() => { w.voice.stop(); });
  await w.flush();
  assert.equal(socket.readyState, 3);
  assert.equal(w.voice.state, 'idle');
  assert.equal(w.track.stopped, true);
});
