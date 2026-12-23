import type { DictationEngine, DictationEvent } from './contract';

/**
 * An engine that sends the voice away, with the computer's own behind it: when
 * the first cannot START (no quota left, no connection), the second takes the
 * dictation, and the words already captured with it. Only ever in that
 * direction: a voice that was to stay here is never sent out because something
 * failed (`recognition.ts`), one that was to leave may always stay.
 *
 * Once the first has started it keeps the dictation: a line dropped halfway is
 * said, not papered over with a second engine that heard half a sentence.
 */
export function withDeviceFallback(
  engine: DictationEngine,
  device: () => DictationEngine | null,
  onFallback: () => void,
): DictationEngine {
  return {
    id: engine.id,
    get label() { return engine.label; },
    get languages() { return engine.languages; },
    get interim() { return engine.interim; },
    availability: () => engine.availability(),
    async start(options) {
      // Held until the start is settled: a failed one must not end the dictation.
      const held: DictationEvent[] = [];
      let settled = false;
      const release = (): void => {
        settled = true;
        for (const event of held) options.onEvent(event);
      };
      try {
        const session = await engine.start({
          ...options,
          onEvent: (event) => { if (settled) options.onEvent(event); else held.push(event); },
        });
        release();
        return session;
      } catch (error) {
        const second = options.signal.aborted ? null : device();
        if (!second) {
          release();
          throw error;
        }
        onFallback();
        return await second.start(options);
      }
    },
  };
}
