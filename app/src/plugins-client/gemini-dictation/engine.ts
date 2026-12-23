import type {
  DictationAvailability, DictationEngine, DictationErrorCode, DictationSession, DictationStartOptions,
} from '@/lib/dictation/contract';
import { downsampleToPcm16, INPUT_MIME, INPUT_RATE, pcm16ToBase64 } from '@/lib/gpt-live/gemini-audio';
import type { GeminiLiveStatus } from '@/lib/gpt-live/status';

/**
 * Dictation by Google's streaming speech-to-text, behind the public contract
 * (`DictationEngine`). The daemon keeps the key and trades it for a one-use
 * token whose setup is locked to transcription (`mode: 'dictation'`); the
 * voice then goes from this window to Google directly.
 *
 * On the wire, `interimInputTranscription` is a guess the next one replaces
 * (a `partial`), `inputTranscription` a finished segment to append (a
 * `final`). A segment Google never finished, because the line dropped or the
 * dictation stopped, is handed over as it was last guessed: words the user saw
 * on screen are not taken back.
 */

export const GEMINI_DICTATION_ENGINE_ID = 'gemini';

/** Past this the start failed: better the computer's own engine than a wait. */
export const SETUP_TIMEOUT_MS = 8_000;
/** After the end of the audio: how long Google may take to finish the last segment... */
export const FINISH_DEADLINE_MS = 5_000;
/** ...how long a silence means there was nothing left to finish... */
export const FINISH_QUIET_MS = 1_200;
/** ...and how long another segment may still follow the last finished one. */
export const FINISH_AFTER_FINAL_MS = 300;

/** The part of a WebSocket this engine uses. */
export type DictationSocket = Pick<WebSocket, 'send' | 'close' | 'readyState' | 'addEventListener'> & { binaryType: BinaryType };

export type GeminiDictationDeps = {
  label: () => string;
  status: () => Promise<GeminiLiveStatus | null>;
  /** Asks the daemon for a token; throws a `DictationStartError` when it has none to give. */
  token: (language: string | null, signal: AbortSignal) => Promise<{ token: string; setup: object }>;
  socket: (token: string) => DictationSocket;
};

export class DictationStartError extends Error {
  constructor(readonly code: DictationErrorCode, message: string) { super(message); }
}

type Frame = {
  setupComplete?: unknown;
  serverContent?: {
    interimInputTranscription?: { text?: unknown };
    inputTranscription?: { text?: unknown };
  };
};

function readFrame(data: unknown): Frame | null {
  let text: string;
  if (typeof data === 'string') text = data;
  else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data);
  else return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' ? parsed as Frame : null;
  } catch {
    return null;
  }
}

/** `WebSocket.OPEN`, spelled out: the tests have no WebSocket global. */
const OPEN = 1;

export function createGeminiDictationEngine(deps: GeminiDictationDeps): DictationEngine {
  return {
    id: GEMINI_DICTATION_ENGINE_ID,
    get label() { return deps.label(); },
    // Empty: it takes any language the surface asks for.
    languages: { codes: [], mode: 'auto' },
    interim: 'live',

    async availability(): Promise<DictationAvailability> {
      const status = await deps.status();
      // Unknown is not "unavailable": the start answers it.
      if (!status) throw new Error('The daemon did not answer.');
      return status.enabled && status.hasKey ? { state: 'ready' } : { state: 'unavailable' };
    },

    async start({ language, signal, onEvent }: DictationStartOptions): Promise<DictationSession> {
      const failed = (error: DictationStartError): DictationStartError => {
        if (!signal.aborted) {
          onEvent({ type: 'error', code: error.code, message: error.message, fatal: true });
          onEvent({ type: 'stopped' });
        }
        return error;
      };

      let minted: { token: string; setup: object };
      try {
        minted = await deps.token(language, signal);
      } catch (error) {
        throw failed(error instanceof DictationStartError ? error : new DictationStartError('network', 'no voice token'));
      }
      if (signal.aborted) throw new DictationStartError('denied', 'aborted');

      const ws = deps.socket(minted.token);
      ws.binaryType = 'arraybuffer';
      let phase: 'opening' | 'running' | 'stopping' | 'ended' = 'opening';
      let guess = '';
      let quiet: ReturnType<typeof setTimeout> | undefined;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let finished: () => void = () => {};
      const done = new Promise<void>((resolve) => { finished = resolve; });

      function close(): void {
        phase = 'ended';
        clearTimeout(quiet);
        clearTimeout(deadline);
        signal.removeEventListener('abort', cancel);
        if (ws.readyState <= OPEN) ws.close(1000);
        finished();
      }
      function cancel(): void {
        if (phase !== 'ended') close();
      }
      /** Ends the session for the product; with `error` when nobody asked for the end. */
      function end(error?: DictationErrorCode): void {
        if (phase === 'ended') return;
        if (guess.trim()) onEvent({ type: 'final', text: guess });
        guess = '';
        if (error) onEvent({ type: 'error', code: error, message: '', fatal: true });
        onEvent({ type: 'stopped' });
        close();
      }
      function armQuiet(wait: number): void {
        clearTimeout(quiet);
        // A segment still open is worth the whole deadline; with none open, a short wait.
        if (!guess.trim()) quiet = setTimeout(() => { end(); }, wait);
      }

      let opened: () => void = () => {};
      let refuse: (error: DictationStartError) => void = () => {};
      const ready = new Promise<void>((resolve, reject) => { opened = resolve; refuse = reject; });

      ws.addEventListener('message', (event) => {
        const frame = readFrame((event as MessageEvent).data);
        if (!frame || phase === 'ended') return;
        if (phase === 'opening') {
          if (frame.setupComplete !== undefined) opened();
          return;
        }
        const interim = frame.serverContent?.interimInputTranscription?.text;
        if (typeof interim === 'string') {
          guess = interim;
          onEvent({ type: 'partial', text: interim });
        }
        const final = frame.serverContent?.inputTranscription?.text;
        if (typeof final === 'string') {
          guess = '';
          if (final.trim()) onEvent({ type: 'final', text: final });
        }
        if (phase === 'stopping' && (typeof interim === 'string' || typeof final === 'string')) armQuiet(FINISH_AFTER_FINAL_MS);
      });
      ws.addEventListener('open', () => { ws.send(JSON.stringify({ setup: minted.setup })); });
      ws.addEventListener('close', () => {
        if (phase === 'opening') refuse(new DictationStartError('network', 'Google closed the session'));
        else end(phase === 'stopping' ? undefined : 'network');
      });

      const onAbort = (): void => { refuse(new DictationStartError('denied', 'aborted')); };
      signal.addEventListener('abort', onAbort, { once: true });
      const late = setTimeout(() => { refuse(new DictationStartError('network', 'Google did not answer')); }, SETUP_TIMEOUT_MS);
      try {
        await ready;
      } catch (error) {
        close();
        throw failed(error as DictationStartError);
      } finally {
        clearTimeout(late);
        signal.removeEventListener('abort', onAbort);
      }
      phase = 'running';
      signal.addEventListener('abort', cancel, { once: true });

      return {
        feed(pcm) {
          if (phase !== 'running' || ws.readyState !== OPEN) return;
          const data = pcm16ToBase64(downsampleToPcm16(pcm, INPUT_RATE));
          ws.send(JSON.stringify({ realtimeInput: { audio: { data, mimeType: INPUT_MIME } } }));
        },
        async stop() {
          if (phase === 'running') {
            phase = 'stopping';
            if (ws.readyState === OPEN) ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
            deadline = setTimeout(() => { end(); }, FINISH_DEADLINE_MS);
            armQuiet(FINISH_QUIET_MS);
          }
          await done;
        },
        cancel,
      };
    },
  };
}
