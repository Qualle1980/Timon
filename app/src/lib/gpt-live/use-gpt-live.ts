'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { t } from '@/lib/i18n';
import {
  appendFragment, closeIdle, emptyTranscript, flushAll, isSpeaking, startRelay, takeDelegation,
  type Step, type VoiceSpeaker, type VoiceTranscript, type VoiceTurn,
} from './bridge';
import { sessionError, type LiveHistoryMessage } from './transport';
import { createVoiceTransport, type VoiceProvider, type VoiceTransport } from './voice-provider';

export { sessionError, type LiveHistoryMessage };

export type GptLiveState = 'idle' | 'connecting' | 'live' | 'closing';

type LiveEvent = {
  type: string;
  delta?: unknown;
  /** `session.speech.unheard`: what should have been said. */
  text?: unknown;
  start_ms?: unknown;
  end_ms?: unknown;
  /** `request`: Gemini's `delegate` argument, used when no transcript was heard. */
  delegation?: { id?: unknown; target?: unknown; request?: unknown };
  error?: { message?: unknown; code?: unknown };
};

/** `session.close` drains pending work before `session.closed`; not forever. */
const CLOSE_TIMEOUT_MS = 15_000;
/** How often silent turns are checked for closing. */
const IDLE_TICK_MS = 300;

export type LiveDelegation = {
  id: string;
  request: string;
  context: string;
  /** Turns folded into the request, whose live bubbles must go. */
  consumed: VoiceTurn[];
};

/** Turns on screen right now: the open ones and the held user turns. */
export type LiveTurns = { visible: VoiceTurn[]; speaking: boolean };

const NO_TURNS: LiveTurns = { visible: [], speaking: false };

function liveTurns(state: VoiceTranscript, now = Date.now()): LiveTurns {
  const open = [state.open.user, state.open.voice].filter((turn): turn is VoiceTurn => !!turn);
  return { visible: [...state.held, ...open], speaking: isSpeaking(state, now) };
}

function timeline(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

function newTurnId(): string {
  return `v_${crypto.randomUUID().replace(/-/g, '')}`;
}

/**
 * A voice session in client delegation: GPT-Live over WebRTC, or Gemini Live
 * over its WebSocket (the default, `provider`), behind the same events.
 *
 * Audio goes browser ↔ OpenAI directly; the daemon only trades the SDP offer
 * (it holds the key). Both transcripts are grouped into turns (`bridge.ts`):
 * `turns` feeds the live bubbles, `onJournal` receives each
 * settled turn to write into the mission, and `onDelegation` the request
 * rebuilt when GPT-Live hands a turn over. `reply` returns the agent's answer
 * for GPT-Live to say; `inform` hands it an answer it never asked for. What
 * GPT-Live says next is that written answer read aloud: its turns are marked
 * `relay` until the user speaks again.
 */
export function useGptLive(opts: {
  onDelegation: (delegation: LiveDelegation) => void;
  onJournal: (turns: VoiceTurn[]) => void;
  /** Read once, when the session opens. */
  history?: () => LiveHistoryMessage[];
  /** Read when a session starts; Gemini Live when absent. */
  provider?: VoiceProvider;
}): {
  state: GptLiveState;
  error: string;
  turns: LiveTurns;
  /** Microphone and GPT-Live's voice, for level meters; null when idle. */
  streams: { mic: MediaStream | null; remote: MediaStream | null };
  start: () => Promise<void>;
  stop: () => void;
  /** `written`: the text is the agent's answer, already in the thread. */
  reply: (delegationId: string, text: string, written: boolean) => void;
  inform: (text: string) => void;
  /** An answer the person did not hear, to say so and offer it again; '' when none. */
  unheard: string;
  /** `''` dismisses; a text marks an answer no session was left to say. */
  setUnheard: (text: string) => void;
} {
  const [state, setState] = useState<GptLiveState>('idle');
  const [error, setError] = useState('');
  const [unheard, setUnheard] = useState('');
  const [turns, setTurns] = useState<LiveTurns>(NO_TURNS);
  const [streams, setStreams] = useState<{ mic: MediaStream | null; remote: MediaStream | null }>({ mic: null, remote: null });
  const transport = useRef<VoiceTransport | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const transcript = useRef<VoiceTranscript>(emptyTranscript());
  const idleTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const finalized = useRef(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const callbacks = useRef(opts);
  callbacks.current = opts;

  /** Applies a transition: new state, settled turns out, screen refreshed. */
  const apply = useCallback((step: Step) => {
    transcript.current = step.state;
    if (step.journal.length > 0) callbacks.current.onJournal(step.journal);
    setTurns(liveTurns(step.state));
  }, []);

  const cleanup = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
    if (idleTimer.current) clearInterval(idleTimer.current);
    idleTimer.current = null;
    // Whatever was said and not yet settled still belongs to the conversation.
    const rest = flushAll(transcript.current);
    if (rest.journal.length > 0) callbacks.current.onJournal(rest.journal);
    transport.current?.close();
    transport.current = null;
    transcript.current = emptyTranscript();
    setTurns(NO_TURNS);
    setStreams({ mic: null, remote: null });
    setState('idle');
  }, []);

  const send = useCallback((event: Record<string, unknown>) => {
    transport.current?.send(event);
  }, []);

  const reply = useCallback((delegationId: string, text: string, written: boolean) => {
    setUnheard('');
    send({ type: 'session.commentary.append', delegation_id: delegationId, content: text });
    if (written) apply(startRelay(transcript.current));
  }, [send, apply]);

  // A null delegation id is OpenAI's "general session context": GPT-Live
  // paraphrases commentary aloud whether or not it delegated anything.
  const inform = useCallback((text: string) => {
    setUnheard('');
    send({ type: 'session.commentary.append', delegation_id: null, content: text });
    apply(startRelay(transcript.current));
  }, [send, apply]);

  const onMessage = useCallback((raw: string) => {
    let event: LiveEvent;
    try { event = JSON.parse(raw) as LiveEvent; } catch { return; }
    switch (event.type) {
      case 'session.started':
        setState('live');
        return;
      case 'session.input_transcript.delta':
      case 'session.output_transcript.delta': {
        if (typeof event.delta !== 'string' || !event.delta) return;
        const speaker: VoiceSpeaker = event.type === 'session.input_transcript.delta' ? 'user' : 'voice';
        apply(appendFragment(
          transcript.current,
          speaker,
          { delta: event.delta, startMs: timeline(event.start_ms), endMs: timeline(event.end_ms) },
          Date.now(),
          newTurnId,
        ));
        return;
      }
      case 'session.speech.unheard':
        if (typeof event.text === 'string') setUnheard(event.text);
        return;
      case 'session.delegation.created': {
        const id = event.delegation?.id;
        // Client mode is the only one this session opens, and OpenAI omits
        // `target` on some events: only an explicit other target is foreign.
        const target = event.delegation?.target;
        if (typeof id !== 'string' || (target !== undefined && target !== null && target !== 'client')) return;
        const delegation = takeDelegation(transcript.current);
        transcript.current = delegation.state;
        setTurns(liveTurns(delegation.state));
        // The person's own words win; Gemini's argument covers a transcript that never came.
        const argument = typeof event.delegation?.request === 'string' ? event.delegation.request.trim() : '';
        const request = delegation.request || argument;
        if (request) {
          callbacks.current.onDelegation({ id, request, context: delegation.context, consumed: delegation.consumed });
        } else {
          // Nothing was heard: let GPT-Live ask again rather than post an empty turn.
          send({ type: 'session.thinking.append', delegation_id: id, content: 'No request was transcribed. Ask the user to repeat.' });
        }
        return;
      }
      case 'session.closed':
        finalized.current = true;
        cleanup();
        return;
      case 'error': {
        const message = typeof event.error?.message === 'string' ? event.error.message : 'unknown error';
        console.warn(`[gpt-live] ${message}`);
        return;
      }
      default:
    }
  }, [apply, cleanup, send]);

  const start = useCallback(async () => {
    if (transport.current) return;
    setError('');
    setUnheard('');
    setState('connecting');
    finalized.current = false;
    const live = createVoiceTransport(callbacks.current.provider ?? 'gemini');
    transport.current = live;
    try {
      audio.current ??= new Audio();
      const opened = await live.connect({
        audio: audio.current,
        history: () => callbacks.current.history?.() ?? [],
        onMessage,
        onDropped: () => {
          if (transport.current !== live || finalized.current) return;
          setError(t('gptLive.errorDropped'));
          cleanup();
        },
        onMic: (mic) => setStreams((current) => ({ ...current, mic })),
        onRemote: (remote) => setStreams((current) => ({ ...current, remote })),
      });
      // A stop() during the exchange already tore the session down.
      if (!opened || transport.current !== live) return;
      idleTimer.current = setInterval(() => {
        const now = Date.now();
        const step = closeIdle(transcript.current, now);
        if (step.state !== transcript.current) { apply(step); return; }
        // GPT-Live's turn stays open through its pauses: the sphere must still
        // stop "speaking" when the audio does.
        const speaking = isSpeaking(step.state, now);
        setTurns((current) => (current.speaking === speaking ? current : { ...current, speaking }));
      }, IDLE_TICK_MS);
    } catch (e) {
      // Stopped meanwhile: the torn-down peer's own failure is no news.
      if (transport.current !== live) return;
      setError((e as Error).message);
      cleanup();
    }
  }, [apply, cleanup, onMessage]);

  const stop = useCallback(() => {
    if (!transport.current?.isOpen) { cleanup(); return; }
    setState('closing');
    // Keep media and events alive until `session.closed`: it carries the
    // final usage and lets pending speech drain.
    send({ type: 'session.close' });
    closeTimer.current = setTimeout(cleanup, CLOSE_TIMEOUT_MS);
  }, [cleanup, send]);

  // Leaving the chat must not leave a billed session running behind it.
  useEffect(() => () => {
    finalized.current = true;
    cleanup();
  }, [cleanup]);

  return { state, error, turns, streams, start, stop, reply, inform, unheard, setUnheard };
}
