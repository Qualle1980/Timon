/**
 * The Gemini Live transport: the browser half of `GeminiSessionCore`. Same
 * public surface as `LiveTransport` (GPT-Live), so the hooks take either.
 *
 * - The daemon trades its key for a one-use ephemeral token whose setup is
 *   locked (`/api/ui/gemini-live/token`); the key never reaches the browser.
 * - The Live WebSocket opens with that token (`BidiGenerateContentConstrained`,
 *   v1beta, `access_token` query parameter) and sends the setup first.
 * - The microphone (echo cancellation and noise suppression on) is resampled
 *   to 16 kHz PCM16 and sent as realtime audio; the core drops every frame
 *   while Gemini's own voice plays.
 * - The 24 kHz PCM output is scheduled gaplessly on an AudioContext, and also
 *   routed to a MediaStream for the level meters.
 *
 * `close()` may come at any time, also in the middle of `connect()`: the
 * exchange then stops at its next step and `connect()` resolves `false`.
 */

import { getLocale, t } from '@/lib/i18n';
import { downsampleToPcm16, OUTPUT_RATE, pcm16ToFloat } from './gemini-audio';
import { GeminiSessionCore } from './gemini-session';
import { sessionError, type LiveTransportOptions } from './transport';

export const GEMINI_LIVE_WS_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';
/** Past this, setupComplete never came: better to say so than to hang. */
const SETUP_TIMEOUT_MS = 15_000;
/** Samples per microphone callback: ~85 ms at 48 kHz. */
const MIC_BUFFER = 4096;
/**
 * Head start of the first buffer after the queue ran dry. 20 ms left no room
 * for network jitter: the next chunk often came late and the voice stuttered
 * (live test 2026-12-02). A small cushion once per utterance costs little.
 */
const PLAYBACK_LEAD_S = 0.18;

type TokenAnswer = { token?: unknown; model?: unknown; setup?: unknown; code?: unknown };

function frameText(data: unknown): Promise<string | null> {
  if (typeof data === 'string') return Promise.resolve(data);
  if (data instanceof ArrayBuffer) return Promise.resolve(new TextDecoder().decode(data));
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.text();
  return Promise.resolve(null);
}

function newAudioContext(sampleRate?: number): AudioContext | null {
  if (typeof window === 'undefined' || !window.AudioContext) return null;
  try {
    return sampleRate ? new AudioContext({ sampleRate }) : new AudioContext();
  } catch {
    return new AudioContext();
  }
}

export class GeminiLiveTransport {
  private ws: WebSocket | null = null;
  private core: GeminiSessionCore | null = null;
  private mic: MediaStream | null = null;
  private micCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private out: AudioContext | null = null;
  private remote: MediaStreamAudioDestinationNode | null = null;
  private readonly playing = new Set<AudioBufferSourceNode>();
  private nextStart = 0;
  private ready = false;
  private closed = false;

  get isClosed(): boolean {
    return this.closed;
  }

  get isOpen(): boolean {
    return !this.closed && this.ready && this.ws?.readyState === WebSocket.OPEN;
  }

  /** Opens the session. `false`: `close()` came first. Throws a message for the person. */
  async connect(opts: LiveTransportOptions): Promise<boolean> {
    // Created before the first await, inside the click that started us: playback is unlocked.
    this.out = newAudioContext(OUTPUT_RATE);
    void this.out?.resume().catch(() => { /* resumed again on the first sample */ });
    try {
      this.mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch {
      throw new Error(t('gptLive.errorMic'));
    }
    if (this.closed) { this.close(); return false; }
    opts.onMic?.(this.mic);
    if (this.out) {
      this.remote = this.out.createMediaStreamDestination();
      opts.onRemote?.(this.remote.stream);
    }

    const res = await fetch('/api/ui/gemini-live/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: opts.mode ?? 'chat',
        language: getLocale(),
        ...(opts.instructions ? { instructions: opts.instructions } : {}),
        history: opts.history?.() ?? [],
      }),
    });
    const body = (await res.json().catch(() => ({}))) as TokenAnswer;
    if (!res.ok || typeof body.token !== 'string') throw new Error(sessionError(body, res.status));
    if (this.closed) return false;
    const setup = body.setup && typeof body.setup === 'object'
      ? body.setup
      : { model: `models/${typeof body.model === 'string' ? body.model : 'gemini-3.8-live'}` };

    let onSetup: () => void = () => undefined;
    const setupDone = new Promise<void>((resolve) => { onSetup = resolve; });
    const core = new GeminiSessionCore({
      emit: (raw) => { if (!this.closed || raw.includes('"session.closed"')) opts.onMessage(raw); },
      sendServer: (message) => this.wsSend(message),
      play: (pcm, rate) => this.play(pcm, rate),
      stopPlayback: () => this.stopPlayback(),
      // A phone suspends or interrupts the context behind the page's back.
      audible: () => this.out?.state === 'running',
      close: () => this.close(),
      onSetupComplete: () => onSetup(),
    });
    this.core = core;

    const ws = new WebSocket(`${GEMINI_LIVE_WS_URL}?access_token=${encodeURIComponent(body.token)}`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    let failSetup: (error: Error) => void = () => undefined;
    const setupFailed = new Promise<never>((_, reject) => { failSetup = reject; });
    // A failure after the race settled must not surface as an unhandled rejection.
    setupFailed.catch(() => undefined);
    ws.addEventListener('open', () => { ws.send(JSON.stringify({ setup })); });
    ws.addEventListener('message', ({ data }) => {
      void frameText(data).then((text) => { if (text !== null && this.ws === ws) core.server(text); });
    });
    ws.addEventListener('close', ({ code, reason }) => {
      if (this.ws !== ws || this.closed) return;
      const detail = `Gemini Live closed the connection (${code}${reason ? ` ${reason}` : ''})`;
      if (!this.ready) { failSetup(new Error(t('gptLive.errorGeneric', { detail }))); return; }
      core.shutdown();
      opts.onMessage(JSON.stringify({ type: 'error', error: { message: detail, code: 'closed' } }));
      opts.onDropped();
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(t('gptLive.errorGeneric', { detail: 'Gemini Live did not answer the setup' }))), SETUP_TIMEOUT_MS);
    });
    try {
      await Promise.race([setupDone, setupFailed, timeout]);
    } finally {
      clearTimeout(timer);
    }
    if (this.closed || this.ws !== ws) return false;
    this.ready = true;
    this.startMic();
    return true;
  }

  /** One hooks event (GPT-Live's vocabulary), translated by the core. */
  send(event: Record<string, unknown>): void {
    if (this.closed) return;
    this.core?.client(event);
  }

  /** Pauses the microphone without ending the session. */
  setMicEnabled(on: boolean): void {
    for (const track of this.mic?.getAudioTracks() ?? []) track.enabled = on;
    this.core?.setMicEnabled(on);
  }

  /** Reads `text` aloud with Gemini's voice, word for word; `done` once played. */
  speak(text: string, done: () => void): void {
    if (!this.isOpen || !this.core) { done(); return; }
    this.core.speak(text, done);
  }

  cancelSpeech(): void {
    this.core?.cancelSpeech();
  }

  /** Stops everything; safe to call twice and during `connect()`. */
  close(): void {
    this.closed = true;
    this.core?.shutdown();
    this.stopPlayback();
    if (this.processor) {
      this.processor.onaudioprocess = null;
      this.processor.disconnect();
    }
    this.processor = null;
    void this.micCtx?.close().catch(() => undefined);
    this.micCtx = null;
    this.mic?.getTracks().forEach((track) => track.stop());
    this.mic = null;
    const ws = this.ws;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) ws.close(1000);
    void this.out?.close().catch(() => undefined);
    this.out = null;
    this.remote = null;
  }

  private wsSend(message: Record<string, unknown>): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(message));
  }

  private startMic(): void {
    if (!this.mic) return;
    const ctx = newAudioContext();
    if (!ctx) return;
    this.micCtx = ctx;
    const source = ctx.createMediaStreamSource(this.mic);
    // A ScriptProcessor rather than a worklet: no module URL for the page's CSP to refuse.
    const processor = ctx.createScriptProcessor(MIC_BUFFER, 1, 1);
    processor.onaudioprocess = (event) => {
      this.core?.micFrame(downsampleToPcm16(event.inputBuffer.getChannelData(0), ctx.sampleRate));
    };
    source.connect(processor);
    // It only runs while connected to the output; its own output stays silent.
    processor.connect(ctx.destination);
    this.processor = processor;
  }

  private play(pcm: Int16Array, rate: number): void {
    const ctx = this.out;
    if (!ctx || this.closed) return;
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
    const buffer = ctx.createBuffer(1, pcm.length, rate);
    buffer.getChannelData(0).set(pcm16ToFloat(pcm));
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    if (this.remote) source.connect(this.remote);
    // Gapless while queued audio is still ahead; only a dry queue gets the cushion.
    const start = this.nextStart > ctx.currentTime ? this.nextStart : ctx.currentTime + PLAYBACK_LEAD_S;
    source.start(start);
    this.nextStart = start + buffer.duration;
    this.playing.add(source);
    source.addEventListener('ended', () => { this.playing.delete(source); });
  }

  private stopPlayback(): void {
    for (const source of this.playing) {
      try { source.stop(); } catch { /* already ended */ }
    }
    this.playing.clear();
    this.nextStart = 0;
  }
}
