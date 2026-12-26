/**
 * The pure half of the Gemini Live transport: no WebSocket, no AudioContext,
 * no React. `gemini-transport.ts` feeds it the server's frames and the
 * microphone's PCM and gives it a way to play audio; the tests drive it with
 * recorded messages and a fake clock.
 *
 * It speaks the hooks' language both ways, so `useGptLive` and
 * `useGeneralVoice` run unchanged on either voice:
 *
 * - server → hooks: the normalized events GPT-Live's data channel carries
 *   (`session.started`, `session.input_transcript.delta`,
 *   `session.output_transcript.delta`, `session.delegation.created`,
 *   `session.closed`, `error`), plus `session.speech.unheard` with the `text`
 *   of a read-out the person did not hear;
 * - hooks → server: the client events the hooks send (`session.close`,
 *   `session.commentary.append`, `session.thinking.append`) become Live API
 *   messages.
 *
 * Gemini is only the voice. Every request goes through the non-blocking
 * `delegate` function (acknowledged at once, silently, so the session never
 * waits on it); Timon's written answer comes back as realtime text marked
 * `GEMINI_SPEAK_MARKER`, which the session's instruction says to read word
 * for word. Mid-session `clientContent` is refused by the 3.x Live models
 * (only initial history), hence realtime text.
 *
 * Echo (measured in an earlier project, 2026-11-13): Gemini heard its own voice through
 * the microphone, and every echo syllable became a new user turn that cut the
 * running answer into pieces. So while Gemini's audio plays, and for
 * `ECHO_TAIL_MS` after, no microphone frame is sent and any input transcript
 * that arrives is dropped.
 */

import { base64ToPcm16, INPUT_MIME, pcm16ToBase64, pcmRate } from './gemini-audio';

/** Opens a text Gemini must read aloud exactly; the daemon's instruction names the same marker. */
export const GEMINI_SPEAK_MARKER = '[TIMON-ANSWER]';
/** Opens a text meant for Gemini alone: followed, never spoken. */
export const GEMINI_NOTE_MARKER = '[TIMON-NOTE]';
/** After Gemini's last sample, the microphone stays shut this long: room reverb and output latency. */
export const ECHO_TAIL_MS = 300;
/** The input transcription has no guaranteed order against the tool call: it gets this long to land. */
export const DELEGATION_SETTLE_MS = 300;
export const DELEGATE_FUNCTION = 'delegate';

// Word-for-word dictation made the voice stiff (live test 2026-12-02): the answer is spoken as
// Gemini's own words instead, every fact kept and nothing added.
const SPEAK_INSTRUCTION = 'Say the following answer aloud in natural, fluent, conversational speech, as if it were your own words, in its language. Keep every fact, name, number and date; add nothing and leave nothing out; never read markdown symbols aloud:';
const DELEGATE_ACK = 'Timon is working on it. Stay silent until its answer arrives.';

/** A read-out with no audio by then will not get any. */
export const NO_AUDIO_MS = 20_000;

/** A read-out never reported over gets this long, plus a little per character, before the reader moves on. */
function speakTimeoutMs(text: string): number {
  return 20_000 + 100 * text.length;
}

export interface GeminiSessionHooks {
  clock?: () => number;
  /** A timer; returns its cancel. */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** One normalized event, as JSON (what the hooks' `onMessage` parses). */
  emit: (raw: string) => void;
  /** One Live API client message. */
  sendServer: (message: Record<string, unknown>) => void;
  /** Queue samples for gapless playback. */
  play: (pcm: Int16Array, rate: number) => void;
  /** Stop and empty the playback queue. */
  stopPlayback: () => void;
  /** False while the browser refuses to play; absent means it plays. */
  audible?: () => boolean;
  /** Close the socket. */
  close: () => void;
  onSetupComplete?: () => void;
}

type Speech = { text: string; done: () => void; heard: boolean; cancels: Array<() => void> };

type FunctionCall = { id?: unknown; name?: unknown; args?: { request?: unknown } };
type ServerMessage = {
  setupComplete?: unknown;
  serverContent?: {
    inputTranscription?: { text?: unknown };
    outputTranscription?: { text?: unknown };
    modelTurn?: { parts?: Array<{ inlineData?: { mimeType?: unknown; data?: unknown } }> };
    interrupted?: unknown;
    turnComplete?: unknown;
  };
  toolCall?: { functionCalls?: FunctionCall[] };
  goAway?: { timeLeft?: unknown };
};

export class GeminiSessionCore {
  private readonly hooks: GeminiSessionHooks;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => () => void;
  /** Clock time at which the queued audio has played out. */
  private playingUntil = 0;
  private micOn = true;
  private speech: Speech | null = null;
  /** Read-outs waiting for the current one to finish. */
  private queue: Array<{ text: string; done: () => void }> = [];
  private closed = false;

  constructor(hooks: GeminiSessionHooks) {
    this.hooks = hooks;
    this.now = hooks.clock ?? Date.now;
    this.schedule = hooks.schedule ?? ((fn, ms) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    });
  }

  /** Gemini (or its echo) may be in the room right now. */
  get echoing(): boolean {
    return this.now() < this.playingUntil + ECHO_TAIL_MS;
  }

  /** One server frame, already decoded to text. Never throws. */
  server(raw: string): void {
    let message: ServerMessage;
    try { message = JSON.parse(raw) as ServerMessage; } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.setupComplete !== undefined) {
      this.emit({ type: 'session.started' });
      this.hooks.onSetupComplete?.();
    }
    const content = message.serverContent;
    if (content && typeof content === 'object') this.content(content);
    const calls = message.toolCall?.functionCalls;
    if (Array.isArray(calls) && calls.length > 0) this.toolCalls(calls);
    if (message.goAway !== undefined) {
      const left = typeof message.goAway?.timeLeft === 'string' ? message.goAway.timeLeft : '?';
      this.emit({ type: 'error', error: { message: `Gemini Live will end the session soon (goAway, ${left} left)`, code: 'go_away' } });
    }
  }

  /** One client event of the hooks (the GPT-Live vocabulary). */
  client(event: Record<string, unknown>): void {
    if (this.closed) return;
    const content = typeof event.content === 'string' ? event.content.trim() : '';
    switch (event.type) {
      case 'session.close':
        this.closed = true;
        this.queue = [];
        this.dropSpeech();
        this.hooks.close();
        this.schedule(() => this.emit({ type: 'session.closed' }), 0);
        return;
      case 'session.commentary.append':
        if (content) this.speak(content, () => undefined);
        return;
      case 'session.thinking.append':
        if (content) this.hooks.sendServer({ realtimeInput: { text: `${GEMINI_NOTE_MARKER} ${content}` } });
        return;
      default:
    }
  }

  /** 16 kHz PCM16 from the microphone; dropped while paused or while Gemini can hear itself. */
  micFrame(pcm: Int16Array): void {
    if (this.closed || !this.micOn || this.echoing || pcm.length === 0) return;
    this.hooks.sendServer({ realtimeInput: { audio: { mimeType: INPUT_MIME, data: pcm16ToBase64(pcm) } } });
  }

  setMicEnabled(on: boolean): void {
    if (on === this.micOn) return;
    this.micOn = on;
    // Lets the server close an utterance the pause cut, instead of waiting on silence.
    if (!on && !this.closed) this.hooks.sendServer({ realtimeInput: { audioStreamEnd: true } });
  }

  /**
   * Reads `text` aloud with Gemini's voice; `done` once it has played out.
   * While another read-out plays, it waits its turn: sent at once, it made
   * Gemini drop the answer it was speaking (live test 2026-12-02).
   */
  speak(text: string, done: () => void): void {
    if (this.closed) { done(); return; }
    if (this.speech) { this.queue.push({ text, done }); return; }
    this.startSpeech(text, done);
  }

  /** Stops the read-out at once and drops the waiting ones; their `done` is never called. */
  cancelSpeech(): void {
    this.queue = [];
    if (!this.speech) return;
    this.dropSpeech();
    this.stopAudio();
  }

  /** The socket ended: nothing more will play. */
  shutdown(): void {
    this.closed = true;
    this.queue = [];
    this.dropSpeech();
  }

  private startSpeech(text: string, done: () => void): void {
    const speech: Speech = { text, done, heard: false, cancels: [] };
    this.speech = speech;
    speech.cancels.push(this.schedule(() => { if (!speech.heard) this.finishSpeech(speech); }, NO_AUDIO_MS));
    speech.cancels.push(this.schedule(() => this.finishSpeech(speech), speakTimeoutMs(text)));
    this.hooks.sendServer({ realtimeInput: { text: `${GEMINI_SPEAK_MARKER} ${SPEAK_INSTRUCTION}\n${text}` } });
  }

  private content(content: NonNullable<ServerMessage['serverContent']>): void {
    const heard = content.inputTranscription?.text;
    if (typeof heard === 'string' && heard && !this.echoing) {
      this.emit({ type: 'session.input_transcript.delta', delta: heard });
    }
    const said = content.outputTranscription?.text;
    // Only the words of a requested read-out: what Gemini says on its own is never
    // played, so it must not land in the chat either ("<no speech>{pause}" bubbles,
    // live test 2026-12-02).
    if (typeof said === 'string' && said && this.speech) this.emit({ type: 'session.output_transcript.delta', delta: said });
    for (const part of content.modelTurn?.parts ?? []) {
      const data = part?.inlineData?.data;
      const mime = typeof part?.inlineData?.mimeType === 'string' ? part.inlineData.mimeType : undefined;
      if (typeof data !== 'string' || !data || (mime && !mime.startsWith('audio/'))) continue;
      this.audio(data, mime);
    }
    if (content.interrupted === true) this.stopAudio();
    if (content.turnComplete === true) {
      const speech = this.speech;
      // A turn that played nothing of the read-out (Gemini's own) does not end it.
      if (speech?.heard) {
        speech.cancels.forEach((cancel) => cancel());
        speech.cancels = [this.schedule(() => this.finishSpeech(speech), Math.max(0, this.playingUntil - this.now()))];
      }
    }
  }

  private audio(data: string, mime: string | undefined): void {
    // Gemini is only the voice of Timon's answers: what it says on its own
    // (a translated tool acknowledgement, a `<no speech>` placeholder) is never
    // played, on the chat as on the General's screen (live test 2026-12-02).
    if (!this.speech) return;
    let pcm: Int16Array;
    try { pcm = base64ToPcm16(data); } catch { return; }
    if (pcm.length === 0) return;
    const rate = pcmRate(mime);
    if (this.speech) this.speech.heard = true;
    this.hooks.play(pcm, rate);
    const now = this.now();
    this.playingUntil = Math.max(now, this.playingUntil) + (pcm.length / rate) * 1000;
  }

  private toolCalls(calls: FunctionCall[]): void {
    const responses: Array<Record<string, unknown>> = [];
    for (const call of calls) {
      const id = typeof call?.id === 'string' ? call.id : null;
      const name = typeof call?.name === 'string' ? call.name : '';
      if (!id) continue;
      if (name !== DELEGATE_FUNCTION) {
        responses.push({ id, name, response: { error: `unknown function ${name || '(none)'}`, scheduling: 'SILENT' } });
        continue;
      }
      responses.push({ id, name, response: { result: DELEGATE_ACK, scheduling: 'SILENT' } });
      const request = typeof call.args?.request === 'string' ? call.args.request.trim() : '';
      this.schedule(() => {
        if (this.closed) return;
        this.emit({ type: 'session.delegation.created', delegation: { id, target: 'client', ...(request ? { request } : {}) } });
      }, DELEGATION_SETTLE_MS);
    }
    if (responses.length > 0) this.hooks.sendServer({ toolResponse: { functionResponses: responses } });
  }

  private stopAudio(): void {
    this.hooks.stopPlayback();
    this.playingUntil = Math.min(this.playingUntil, this.now());
  }

  private finishSpeech(speech: Speech): void {
    if (this.speech !== speech) return;
    speech.cancels.forEach((cancel) => cancel());
    this.speech = null;
    if (!speech.heard || this.hooks.audible?.() === false) {
      // Whatever is still queued must not start later, on top of a second playing.
      this.stopAudio();
      this.emit({ type: 'session.speech.unheard', text: speech.text });
    }
    speech.done();
    const next = this.queue.shift();
    if (next && !this.closed) this.startSpeech(next.text, next.done);
  }

  private dropSpeech(): void {
    const speech = this.speech;
    if (!speech) return;
    speech.cancels.forEach((cancel) => cancel());
    this.speech = null;
  }

  private emit(event: Record<string, unknown>): void {
    this.hooks.emit(JSON.stringify(event));
  }
}
