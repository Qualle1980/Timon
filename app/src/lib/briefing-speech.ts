/**
 * The pieces a click on a briefing's read-aloud button asks the voice for. The daemon makes them
 * ahead of time (`/api/briefing-speech`), so both ways must build the very same texts: this is the
 * one place that puts summary, speech text and splitting together for that.
 */
import { toDeleteItems, type Briefing } from '@/lib/briefing';
import { briefingSpokenSummary } from '@/lib/briefing-spoken';
import { markdownToSpeech, splitForSpeech } from '@/lib/read-aloud';
import { speechLabels } from '@/lib/speech-labels';

export function briefingSpeechPieces(briefing: Briefing): string[] {
  const spoken = briefingSpokenSummary(briefing.sections, toDeleteItems(briefing));
  return splitForSpeech(markdownToSpeech(spoken, speechLabels()));
}
