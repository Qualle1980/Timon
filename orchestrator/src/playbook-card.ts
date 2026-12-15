/**
 * The rules the General is told: those the person pinned, in a short block next to the core card
 * (`core-card.ts`) in the prompt of a General launch and of the person's own conversation.
 *
 * Pinned only. A worker's rules come from code tasks and would cost every General turn their
 * tokens; pinning is the person saying "this one for you too". The General sees the rule and how
 * often it helped, never a score: it would work towards the figure (plan of 2026-12-14, question 2).
 *
 * Made at most once a day, like the core card, so the prompt prefix stays identical for the
 * provider's cache: a rule pinned or switched off today changes the block tomorrow. With nothing
 * pinned, or hints switched off, the block is the empty string and the prompt byte for byte the same.
 */
import { listShownRules } from './lesson-patterns.js';
import { playbookLines } from './playbook.js';
import { settingBool } from './settings.js';
import { scanForSecrets } from './vault.js';

/** The block, made now from the rule book. */
export function buildPlaybookCard(): string {
  const rules = listShownRules().filter((rule) => rule.pinned_at !== null && scanForSecrets(rule.advice).length === 0);
  const lines = playbookLines(rules);
  return lines.length > 0 ? `${lines.join('\n')}\n\n` : '';
}

let kept: { day: string; block: string } | null = null;

/** The block for today. Off with the hints' switch; a failure gives no block rather than a failed launch. */
export function playbookCardBlock(now: number = Date.now()): string {
  try {
    // Read on each launch: switching the hints off takes effect at once.
    if (!settingBool('TIMON_LESSON_HINTS_ENABLED')) return '';
    const day = new Date(now).toDateString();
    if (kept?.day !== day) kept = { day, block: buildPlaybookCard() };
    return kept.block;
  } catch (err) {
    console.warn(`[playbook-card] not made: ${(err as Error).message}`);
    return '';
  }
}
