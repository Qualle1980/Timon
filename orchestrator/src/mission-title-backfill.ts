/**
 * Once, late and in small chunks: a conversation that a person opened and that never got a title (the title window
 * counted tool results as messages, see `mission-titles.ts`) is named after the first words of the first message the
 * human typed. No model call, nothing blocks the start, and a second run changes nothing: a titled mission is not
 * selected, and a title a person or a launcher set is never overwritten (`setMissionTitleIfUnclaimed`).
 *
 * A title that a person cleared on purpose has no source either and is named again: the list shows the first message
 * for such a chat anyway, so the title is the same words.
 */
import { dbApi } from './db.js';
import { bootStallMark } from './boot-stall-mark.js';
import { missionHumanMessages, missionTitleEligible, sanitizeTitle } from './mission-titles.js';

/** Settings key: present = the backfill ran to the end. */
export const MISSION_TITLE_BACKFILL_KEY = 'mission_titles.backfilled';
export const MISSION_TITLE_BACKFILL_DELAY_MS = 120_000;
/** The title is the first words, not a sentence. */
const TITLE_WORDS = 8;
const CHUNK = 25;

/** The first words of a message as a title, or ''. */
export function firstWordsTitle(message: string): string {
  const words = message.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const cut = words.slice(0, TITLE_WORDS).join(' ');
  return sanitizeTitle(words.length > TITLE_WORDS ? `${cut}…` : cut);
}

export type MissionTitleBackfill = { titled: number; complete: boolean };

export async function backfillMissionTitles(opts: { pauseMs?: number; chunk?: number } = {}): Promise<MissionTitleBackfill> {
  bootStallMark('mission-titles:backfill');
  try {
    if (dbApi.getAllSettings()[MISSION_TITLE_BACKFILL_KEY]) return { titled: 0, complete: true };
    let titled = 0;
    let after = '';
    for (;;) {
      const ids = dbApi.listUntitledConversationIdsAfter(after, opts.chunk ?? CHUNK);
      if (!ids.length) break;
      for (const id of ids) {
        after = id;
        try {
          const mission = dbApi.getMission(id);
          if (!mission || !missionTitleEligible(mission)) continue;
          const first = missionHumanMessages(mission)[0];
          const title = first ? firstWordsTitle(first) : '';
          if (title && dbApi.setMissionTitleIfUnclaimed(id, title, 'generated')) titled += 1;
        } catch (err) {
          console.warn(`[mission-titles] backfill could not title ${id.slice(0, 8)}: ${(err as Error).message}`);
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      await new Promise((r) => setTimeout(r, opts.pauseMs ?? 50));
    }
    dbApi.setSetting(MISSION_TITLE_BACKFILL_KEY, String(Date.now()));
    if (titled > 0) console.log(`[mission-titles] ${titled} untitled conversation(s) named after their first words, once`);
    return { titled, complete: true };
  } finally {
    bootStallMark(null);
  }
}

/** Runs the backfill once after `delayMs`; the returned function stops it. */
export function armMissionTitleBackfill(delayMs = MISSION_TITLE_BACKFILL_DELAY_MS): () => void {
  let stopped = false;
  const timer = setTimeout(() => {
    if (stopped) return;
    backfillMissionTitles().catch((err: unknown) => {
      console.warn(`[mission-titles] backfill failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, delayMs);
  timer.unref?.();
  return () => { stopped = true; clearTimeout(timer); };
}
