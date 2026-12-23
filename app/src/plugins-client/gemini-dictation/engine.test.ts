/**
 * Gemini dictation against a fake daemon and a fake socket: what it sends,
 * how Google's guesses and finished segments become the contract's events,
 * and that no word seen on screen is lost when the line drops or the user stops.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { DictationEngine, DictationEvent } from '@/lib/dictation/contract';
import { withDeviceFallback } from '@/lib/dictation/device-fallback';
import { createGeminiDictationEngine, DictationStartError, type DictationSocket } from './engine';

const SETUP = { model: 'models/gemini-transcribe-live-1' };

class FakeSocket {
  readyState = 0;
  binaryType: BinaryType = 'blob';
  readonly sent: Array<Record<string, unknown>> = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close(): void { this.readyState = 3; }
  open(): void { this.readyState = 1; this.emit('open'); }
  frame(value: unknown): void { this.emit('message', { data: new TextEncoder().encode(JSON.stringify(value)).buffer }); }
  drop(): void { this.readyState = 3; this.emit('close'); }
}

const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });

function rig(token: () => Promise<{ token: string; setup: object }> = async () => ({ token: 'one-use', setup: SETUP })) {
  const socket = new FakeSocket();
  const events: DictationEvent[] = [];
  const asked: Array<string | null> = [];
  const controller = new AbortController();
  const engine = createGeminiDictationEngine({
    label: () => 'Gemini',
    status: async () => ({ enabled: true, hasKey: true, secretName: 'K', model: 'm' }),
    token: (language) => { asked.push(language); return token(); },
    socket: () => socket as unknown as DictationSocket,
  });
  const start = () => engine.start({ language: 'de', signal: controller.signal, onEvent: (event) => { events.push(event); } });
  return { socket, events, asked, controller, engine, start };
}

async function started() {
  const r = rig();
  const starting = r.start();
  await tick();
  r.socket.open();
  r.socket.frame({ setupComplete: {} });
  const session = await starting;
  return { ...r, session };
}

const interim = (text: string) => ({ serverContent: { interimInputTranscription: { text } } });
const final = (text: string) => ({ serverContent: { inputTranscription: { text } } });

test('the setup goes first, then 16 kHz PCM16; guesses replace each other, finished segments add up', async () => {
  const { socket, events, asked, session } = await started();
  assert.deepEqual(asked, ['de']);
  assert.deepEqual(socket.sent, [{ setup: SETUP }]);
  session.feed(Float32Array.from([0, 1, -1]));
  assert.deepEqual(socket.sent[1], { realtimeInput: { audio: { data: 'AAD/fwCA', mimeType: 'audio/pcm;rate=16000' } } });
  socket.frame(interim('Guten'));
  socket.frame(interim('Guten Morgen'));
  socket.frame(final('Guten Morgen.'));
  assert.deepEqual(events, [
    { type: 'partial', text: 'Guten' }, { type: 'partial', text: 'Guten Morgen' }, { type: 'final', text: 'Guten Morgen.' },
  ]);
  session.cancel();
});

test('stop says the audio is over, waits for the last segment, and ends once', async () => {
  const { socket, events, session } = await started();
  socket.frame(interim('Bis morg'));
  const stopping = session.stop();
  assert.deepEqual(socket.sent.at(-1), { realtimeInput: { audioStreamEnd: true } });
  session.feed(Float32Array.from([0]));
  assert.equal(socket.sent.length, 2, 'nothing is sent after the end of the audio');
  socket.frame(final('Bis morgen.'));
  await stopping;
  assert.deepEqual(events.slice(1), [{ type: 'final', text: 'Bis morgen.' }, { type: 'stopped' }]);
  assert.equal(socket.readyState, 3);
});

test('a line that drops keeps the words on screen, then says it failed', async () => {
  const { socket, events } = await started();
  socket.frame(interim('Ruf bitte an'));
  socket.drop();
  assert.deepEqual(events.slice(1), [
    { type: 'final', text: 'Ruf bitte an' },
    { type: 'error', code: 'network', message: '', fatal: true },
    { type: 'stopped' },
  ]);
});

test('an abort closes the line in silence, also while it opens', async () => {
  const running = await started();
  running.controller.abort();
  assert.equal(running.socket.readyState, 3);
  assert.deepEqual(running.events, []);

  const opening = rig();
  const starting = opening.start();
  await tick();
  opening.controller.abort();
  await assert.rejects(starting);
  assert.equal(opening.socket.readyState, 3);
  assert.deepEqual(opening.events, []);
});

function deviceEngine(heard: string[]): DictationEngine {
  return {
    id: 'local', label: 'Local', languages: { codes: [], mode: 'auto' }, interim: 'live',
    availability: async () => ({ state: 'ready' }),
    start: async ({ onEvent }) => {
      heard.push('start');
      onEvent({ type: 'final', text: 'auf dem Laptop' });
      return { feed: () => {}, stop: async () => {}, cancel: () => {} };
    },
  };
}

test('out of quota: the computer takes the dictation, and the failure does not end it', async () => {
  const r = rig(async () => { throw new DictationStartError('busy', 'gemini_live_rate_limited'); });
  const heard: string[] = [];
  let told = 0;
  const both = withDeviceFallback(r.engine, () => deviceEngine(heard), () => { told += 1; });
  await both.start({ language: 'de', signal: r.controller.signal, onEvent: (event) => { r.events.push(event); } });
  assert.deepEqual(heard, ['start']);
  assert.equal(told, 1);
  assert.deepEqual(r.events, [{ type: 'final', text: 'auf dem Laptop' }]);
});

test('no engine on this computer: the failure is said', async () => {
  const r = rig(async () => { throw new DictationStartError('busy', 'gemini_live_rate_limited'); });
  const alone = withDeviceFallback(r.engine, () => null, () => assert.fail('nothing to fall back on'));
  await assert.rejects(alone.start({ language: 'de', signal: r.controller.signal, onEvent: (event) => { r.events.push(event); } }));
  assert.deepEqual(r.events.map((event) => event.type), ['error', 'stopped']);
});
