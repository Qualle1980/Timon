/**
 * The Gemini Live session core, driven with server messages in the shape of
 * the Live API reference (camelCase JSON, as the WebSocket delivers them):
 * what the hooks receive is the same normalized event JSON GPT-Live's data
 * channel gives them, the `delegate` call becomes a client delegation, and
 * the voice never hears itself (an earlier project, 2026-11-13: every echo syllable
 * became a user turn and cut the running answer into pieces).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DELEGATION_SETTLE_MS, ECHO_TAIL_MS, GEMINI_NOTE_MARKER, GEMINI_SPEAK_MARKER, GeminiSessionCore, NO_AUDIO_MS,
} from './gemini-session';
import { pcm16ToBase64 } from './gemini-audio';

type Harness = {
  core: GeminiSessionCore;
  events: Array<Record<string, unknown>>;
  wire: Array<Record<string, unknown>>;
  played: Int16Array[];
  stops: number;
  closes: number;
  now: { ms: number };
  advance: (ms: number) => void;
};

/** A fake clock with its own timers, so delays run in order without waiting. */
function harness(extra: { audible?: () => boolean } = {}): Harness {
  const now = { ms: 1_000_000 };
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const h: Harness = {
    core: null as unknown as GeminiSessionCore,
    events: [],
    wire: [],
    played: [],
    stops: 0,
    closes: 0,
    now,
    advance(ms) {
      const until = now.ms + ms;
      for (;;) {
        const next = timers.filter((t) => t.live && t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now.ms = next.at;
        next.live = false;
        next.fn();
      }
      now.ms = until;
    },
  };
  h.core = new GeminiSessionCore({
    clock: () => now.ms,
    schedule: (fn, ms) => {
      const timer = { at: now.ms + ms, fn, live: true };
      timers.push(timer);
      return () => { timer.live = false; };
    },
    emit: (raw) => h.events.push(JSON.parse(raw) as Record<string, unknown>),
    sendServer: (message) => h.wire.push(message),
    play: (pcm) => { h.played.push(pcm); },
    stopPlayback: () => { h.stops += 1; },
    close: () => { h.closes += 1; },
    ...extra,
  });
  return h;
}

const server = (h: Harness, message: unknown) => h.core.server(JSON.stringify(message));
/** 24 kHz mono PCM16: `ms` of audio, as Gemini sends it. */
function audioPart(ms: number): Record<string, unknown> {
  const pcm = new Int16Array((24_000 * ms) / 1000).fill(1000);
  return { inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm16ToBase64(pcm) } };
}
const micFrame = () => new Int16Array(1600).fill(500);
/** A read-out in flight: Gemini's audio is played only for one. Its request leaves the wire empty. */
function reading(h: Harness): void {
  h.core.speak('Eine Antwort.', () => undefined);
  h.wire.length = 0;
}

test('setupComplete opens the session; the transcriptions become the normalized deltas', () => {
  const h = harness();
  server(h, { setupComplete: {} });
  server(h, { serverContent: { inputTranscription: { text: 'Wie ist ' } } });
  server(h, { serverContent: { inputTranscription: { text: 'das Wetter?' } } });
  // Gemini's own words are not shown; those of a requested read-out are.
  server(h, { serverContent: { outputTranscription: { text: '<no speech>{pause}' } } });
  reading(h);
  server(h, { serverContent: { outputTranscription: { text: 'Morgen regnet es.' } } });
  assert.deepEqual(h.events, [
    { type: 'session.started' },
    { type: 'session.input_transcript.delta', delta: 'Wie ist ' },
    { type: 'session.input_transcript.delta', delta: 'das Wetter?' },
    { type: 'session.output_transcript.delta', delta: 'Morgen regnet es.' },
  ]);
});

test('the delegate call becomes a client delegation, acknowledged at once so the session never stalls', () => {
  const h = harness();
  server(h, { toolCall: { functionCalls: [{ id: 'fc_1', name: 'delegate', args: { request: 'Wie ist das Wetter?' } }] } });
  // The ack goes out at once, silent: Gemini must not talk over the wait.
  assert.deepEqual(h.wire, [{
    toolResponse: {
      functionResponses: [{ id: 'fc_1', name: 'delegate', response: { result: 'Timon is working on it. Stay silent until its answer arrives.', scheduling: 'SILENT' } }],
    },
  }]);
  // The delegation waits a moment for a late input transcription.
  assert.equal(h.events.length, 0);
  h.advance(DELEGATION_SETTLE_MS);
  assert.deepEqual(h.events, [{
    type: 'session.delegation.created',
    delegation: { id: 'fc_1', target: 'client', request: 'Wie ist das Wetter?' },
  }]);
});

test('an unknown function is answered with an error and never delegated', () => {
  const h = harness();
  server(h, { toolCall: { functionCalls: [{ id: 'fc_2', name: 'google_search', args: {} }] } });
  h.advance(DELEGATION_SETTLE_MS);
  assert.equal(h.events.length, 0);
  const response = (h.wire[0] as { toolResponse: { functionResponses: Array<{ response: { error?: string } }> } }).toolResponse.functionResponses[0]!;
  assert.match(response.response.error ?? '', /unknown function/);
});

test('a relayed answer is spoken; a second one waits for the first; a thinking note is never spoken', () => {
  const h = harness();
  const texts = () => h.wire.map((m) => (m as { realtimeInput: { text: string } }).realtimeInput.text);
  h.core.client({ type: 'session.commentary.append', delegation_id: 'fc_1', content: 'Morgen regnet es in Berlin.' });
  h.core.client({ type: 'session.commentary.append', delegation_id: null, content: 'Der Build ist fertig.' });
  h.core.client({ type: 'session.thinking.append', delegation_id: 'fc_1', content: 'No request was transcribed. Ask the user to repeat.' });
  assert.equal(texts().length, 2, 'the second answer is not sent while the first is spoken');
  assert.ok(texts()[0]!.startsWith(GEMINI_SPEAK_MARKER));
  assert.ok(texts()[0]!.endsWith('\nMorgen regnet es in Berlin.'));
  assert.ok(texts()[1]!.startsWith(GEMINI_NOTE_MARKER));
  server(h, { serverContent: { modelTurn: { parts: [audioPart(400)] } } });
  server(h, { serverContent: { turnComplete: true } });
  h.advance(400);
  assert.equal(texts().length, 3, 'the waiting answer goes out once the first has played');
  assert.ok(texts()[2]!.endsWith('\nDer Build ist fertig.'));
});

test('LIVE 2026-12-02: an answer arriving mid read-out never cuts it; cancel drops the waiting ones', () => {
  const h = harness();
  h.core.speak('Einen Moment, bitte.', () => undefined);
  server(h, { serverContent: { modelTurn: { parts: [audioPart(1500)] } } });
  h.core.client({ type: 'session.commentary.append', delegation_id: 'fc_1', content: 'Ramadan 2027 beginnt am 8. Februar.' });
  assert.equal(h.stops, 0, 'nothing was cut off');
  assert.equal(h.wire.length, 1, 'the answer waits');
  h.core.speak('Noch etwas.', () => undefined);
  h.core.cancelSpeech();
  assert.equal(h.stops, 1);
  h.advance(60_000);
  assert.equal(h.wire.length, 1, 'cancelled: the waiting ones are never sent');
});

test('session.close closes the socket and reports session.closed', () => {
  const h = harness();
  h.core.client({ type: 'session.close' });
  assert.equal(h.closes, 1);
  h.advance(0);
  assert.deepEqual(h.events, [{ type: 'session.closed' }]);
});

test('model audio is decoded and played; interrupted stops the playback', () => {
  const h = harness();
  reading(h);
  server(h, { serverContent: { modelTurn: { parts: [audioPart(100), { text: 'thought' }] } } });
  assert.equal(h.played.length, 1);
  assert.equal(h.played[0]!.length, 2400);
  assert.equal(h.played[0]![0], 1000);
  server(h, { serverContent: { interrupted: true } });
  assert.equal(h.stops, 1);
});

test('ECHO: the microphone is not sent while Gemini plays, nor during the tail after it', () => {
  const h = harness();
  h.core.micFrame(micFrame());
  assert.equal(h.wire.length, 1, 'the mic flows before any playback');
  const sent = h.wire[0] as { realtimeInput: { audio: { mimeType: string; data: string } } };
  assert.equal(sent.realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');

  reading(h);
  server(h, { serverContent: { modelTurn: { parts: [audioPart(1000)] } } });
  server(h, { serverContent: { modelTurn: { parts: [audioPart(500)] } } });
  h.wire.length = 0;
  for (const step of [0, 400, 800, 1400, 1500 + ECHO_TAIL_MS - 1]) {
    h.now.ms = 1_000_000 + step;
    h.core.micFrame(micFrame());
  }
  assert.equal(h.wire.length, 0, 'no frame while the 1.5 s of voice play, nor in the tail');
  h.now.ms = 1_000_000 + 1500 + ECHO_TAIL_MS;
  h.core.micFrame(micFrame());
  assert.equal(h.wire.length, 1, 'the mic reopens once the tail is over');
});

test('ECHO: input transcripts heard during own playback are ignored, a real one after it counts', () => {
  const h = harness();
  reading(h);
  server(h, { serverContent: { modelTurn: { parts: [audioPart(800)] } } });
  // The recorded failure: Gemini's own words come back as the user's.
  h.now.ms += 300;
  server(h, { serverContent: { inputTranscription: { text: 'Mor' } } });
  h.now.ms += 600;
  server(h, { serverContent: { inputTranscription: { text: 'gen reg' } } });
  assert.equal(h.events.filter((e) => e.type === 'session.input_transcript.delta').length, 0);
  h.now.ms += ECHO_TAIL_MS;
  server(h, { serverContent: { inputTranscription: { text: 'Danke' } } });
  assert.deepEqual(h.events.filter((e) => e.type === 'session.input_transcript.delta'), [{ type: 'session.input_transcript.delta', delta: 'Danke' }]);
});

test('ECHO: an interruption ends the playback window at once, the tail still applies', () => {
  const h = harness();
  reading(h);
  server(h, { serverContent: { modelTurn: { parts: [audioPart(5000)] } } });
  h.now.ms += 1000;
  server(h, { serverContent: { interrupted: true } });
  h.now.ms += ECHO_TAIL_MS - 1;
  h.wire.length = 0;
  h.core.micFrame(micFrame());
  assert.equal(h.wire.length, 0);
  h.now.ms += 1;
  h.core.micFrame(micFrame());
  assert.equal(h.wire.length, 1);
});

test('a paused microphone sends nothing and ends the audio stream once', () => {
  const h = harness();
  h.core.setMicEnabled(false);
  h.core.setMicEnabled(false);
  h.core.micFrame(micFrame());
  assert.deepEqual(h.wire, [{ realtimeInput: { audioStreamEnd: true } }]);
  h.core.setMicEnabled(true);
  h.core.micFrame(micFrame());
  assert.equal(h.wire.length, 2);
});

test('Gemini\'s own audio is dropped (a translated ack, a placeholder), a requested read-out is played and reports its end', () => {
  const h = harness();
  server(h, { serverContent: { modelTurn: { parts: [audioPart(200)] } } });
  server(h, { serverContent: { turnComplete: true } });
  assert.equal(h.played.length, 0, 'the ear never speaks on its own');

  let done = 0;
  h.core.speak('Version 2: Der Plan steht.', () => { done += 1; });
  const text = (h.wire.at(-1) as { realtimeInput: { text: string } }).realtimeInput.text;
  assert.ok(text.startsWith(GEMINI_SPEAK_MARKER) && text.endsWith('\nVersion 2: Der Plan steht.'));
  server(h, { serverContent: { modelTurn: { parts: [audioPart(600)] } } });
  assert.equal(h.played.length, 1);
  server(h, { serverContent: { turnComplete: true } });
  assert.equal(done, 0, 'done waits for the queued audio to finish');
  h.advance(600);
  assert.equal(done, 1);
  // Afterwards Gemini is the silent ear again.
  server(h, { serverContent: { modelTurn: { parts: [audioPart(200)] } } });
  assert.equal(h.played.length, 1);
});

test('a cancelled read-out stops the voice and never reports done', () => {
  const h = harness();
  let done = 0;
  h.core.speak('Ein langer Text.', () => { done += 1; });
  server(h, { serverContent: { modelTurn: { parts: [audioPart(3000)] } } });
  h.core.cancelSpeech();
  assert.equal(h.stops, 1);
  server(h, { serverContent: { turnComplete: true } });
  h.advance(60_000);
  assert.equal(done, 0);
});

test('a read-out whose turn never completes still ends, so the reader is not stuck', () => {
  const h = harness();
  let done = 0;
  h.core.speak('Kurz.', () => { done += 1; });
  h.advance(30_000);
  assert.equal(done, 1);
});

test('goAway and malformed frames never throw; goAway is reported as an error event', () => {
  const h = harness();
  h.core.server('not json');
  h.core.server(JSON.stringify(null));
  server(h, { goAway: { timeLeft: '10s' } });
  assert.deepEqual(h.events, [{ type: 'error', error: { message: 'Gemini Live will end the session soon (goAway, 10s left)', code: 'go_away' } }]);
});

test('a read-out the browser refuses to play, or that brings no audio, is reported', () => {
  const unheard = (audible: boolean, audio: boolean) => {
    const h = harness({ audible: () => audible });
    let done = false;
    h.core.speak('Die Antwort.', () => { done = true; });
    if (audio) server(h, { serverContent: { modelTurn: { parts: [audioPart(100)] }, turnComplete: true } });
    h.advance(audio ? 200 : NO_AUDIO_MS);
    assert.ok(done, 'the reader moves on');
    return h.events.filter((e) => e.type === 'session.speech.unheard').map((e) => e.text);
  };
  assert.deepEqual(unheard(false, true), ['Die Antwort.']);
  assert.deepEqual(unheard(true, false), ['Die Antwort.']);
  assert.deepEqual(unheard(true, true), []);
});
