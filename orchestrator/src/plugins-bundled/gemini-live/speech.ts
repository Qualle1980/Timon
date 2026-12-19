/**
 * Speaks a list of script pieces with the read-aloud machinery (narrator session, coverage check,
 * A-B-A fallback) and hands each finished piece to the caller. Nothing here touches the disk or
 * the network by itself: the sampler is injected, the caller stores the audio.
 *
 * One piece at a time: the free Gemini quota allows no parallel sessions, and a failure stops the
 * run at once so the remaining pieces cost nothing.
 */
import {
  asWav, readAloudWithFallback, SampleIncompleteError, LiveSampleError, READ_ALOUD_MAX_CHARS, STYLE_MAX_CHARS,
  type ReadSampler,
} from './routes.js';

/** Most pieces one call speaks. */
export const SPEECH_MAX_PIECES = 40;
export { READ_ALOUD_MAX_CHARS as SPEECH_PIECE_MAX_CHARS, STYLE_MAX_CHARS as SPEECH_STYLE_MAX_CHARS };

/**
 * After this long a call starts no further piece and answers with what is done. The callers give up
 * on their own (codex at 60 s, node's `fetch` at 300 s without an answer), and the longest single
 * piece (three tries) still ends below the second limit.
 */
export const SPEECH_CALL_BUDGET_MS = 45_000;

/** The Live model speaks 16-bit mono PCM at 24 kHz. */
const PCM_BYTES_PER_SECOND = 24_000 * 2;

export type SpokenPiece = { n: number; wav: Buffer; seconds: number; coverage: number };
export type SpeechFailure = { n: number; reason: 'incomplete' | 'refused' | 'no_audio'; closeCode: number | null };

/**
 * Speaks `pieces` in order. `onPiece` runs after each finished piece (it stores the file); a throw
 * there ends the run like a failed piece would. Returns the failure, or null when none failed.
 * `start` is the number of the first piece to speak; `stop` is asked before every further piece.
 */
export async function speakPieces(
  key: string,
  voice: string | null,
  pieces: readonly string[],
  style: string | undefined,
  sample: ReadSampler,
  onPiece: (piece: SpokenPiece) => void | Promise<void>,
  opts: { start?: number; stop?: () => boolean } = {},
): Promise<SpeechFailure | null> {
  const first = (opts.start ?? 1) - 1;
  for (let i = first; i < pieces.length; i += 1) {
    if (i > first && opts.stop?.()) return null;
    const n = i + 1;
    let pcm: Buffer;
    let coverage: number;
    try {
      const result = await readAloudWithFallback(key, voice, pieces[i]!, sample, style);
      pcm = result.pcm;
      coverage = result.coverage;
    } catch (error) {
      if (error instanceof SampleIncompleteError) return { n, reason: 'incomplete', closeCode: null };
      return { n, reason: 'refused', closeCode: error instanceof LiveSampleError ? error.closeCode : null };
    }
    if (pcm.length === 0) return { n, reason: 'no_audio', closeCode: null };
    const raw = pcm.subarray(0, 4).toString('latin1') === 'RIFF' ? Math.max(0, pcm.length - 44) : pcm.length;
    await onPiece({ n, wav: asWav(pcm), seconds: Math.round((raw / PCM_BYTES_PER_SECOND) * 10) / 10, coverage: Math.round(coverage * 100) });
  }
  return null;
}
