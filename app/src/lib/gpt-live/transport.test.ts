/**
 * p13s7codex2 L7: the chat history goes into the session request as it is
 * after the microphone permission and ICE, not as it was at the click.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

test('history is read after the microphone permission, right before the session request', async (t) => {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    if (!saved.has(key)) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  t.after(() => { for (const [key, d] of saved) { if (d) Object.defineProperty(globalThis, key, d); else Reflect.deleteProperty(globalThis, key); } });
  const track = { enabled: true, stop() {} };
  let allow: () => void = () => undefined;
  install('navigator', {
    mediaDevices: {
      getUserMedia: () => new Promise((resolve) => { allow = () => resolve({ getAudioTracks: () => [track], getTracks: () => [track] }); }),
    },
  });
  install('RTCPeerConnection', class {
    iceGatheringState = 'complete';
    localDescription = { sdp: 'offer' };
    addEventListener() {}
    removeEventListener() {}
    addTrack() {}
    createDataChannel() { return { readyState: 'open', addEventListener() {}, close() {}, send() {} }; }
    async createOffer() { return {}; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  });
  let body: { history?: unknown } = {};
  install('fetch', async (_url: string, init?: RequestInit) => {
    body = JSON.parse(String(init?.body)) as typeof body;
    return new Response(JSON.stringify({ sdp: 'answer' }), { status: 200 });
  });
  const { LiveTransport } = await import('./transport');
  let history: { role: 'user' | 'assistant'; text: string }[] = [{ role: 'user', text: 'hi' }];
  const live = new LiveTransport();
  const opened = live.connect({ muted: true, history: () => history, onMessage: () => undefined, onDropped: () => undefined });
  await new Promise((r) => setImmediate(r));
  // The agent answers while the permission prompt is still open.
  history = [...history, { role: 'assistant', text: 'the late answer' }];
  allow();
  assert.equal(await opened, true);
  assert.deepEqual(body.history, history, 'the answer given during the prompt is in the context');
  live.close();
});
