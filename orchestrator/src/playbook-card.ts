/**
 * The rules the General is told: those the person pinned and those learned from its own runs, in a
 * short block next to the core card
 * (`core-card.ts`) in the prompt of a General launch and of the person's own conversation.
 *
 * A worker's rules come from code tasks and would cost every General turn their tokens, so they
 * stay out unless the person pins one: "this one for you too". A rule from the General's own runs
 * has no other reader; the evening adviser has taken it over before it gets here. The General sees the rule and how
 * often it helped, never a score: it would work towards the figure (plan of 2026-12-14, question 2).
 *
 * Made at most once a day, like the core card, so the prompt prefix stays identical for the
 * provider's cache: a rule pinned or switched off today changes the block tomorrow. With nothing
 * pinned, or hints switched off, the block is the empty string and the prompt byte for byte the same.
 */
import { listShownRules, patternScope, recordRulesShown, type PatternRow } from './lesson-patterns.js';
import { playbookLines, playbookRules } from './playbook.js';
import { settingBool } from './settings.js';
import { scanForSecrets } from './vault.js';

function forGeneral(rule: PatternRow): boolean {
  if (rule.pinned_at !== null) return true;
  const { taskTypes } = patternScope(rule);
  return taskTypes.length > 0 && taskTypes.every((type) => type === 'general_run');
}

type Card = { block: string; ruleIds: string[] };

function makeCard(): Card {
  const rules = listShownRules().filter((rule) => forGeneral(rule) && scanForSecrets(rule.advice).length === 0);
  const lines = playbookLines(rules);
  return {
    block: lines.length > 0 ? `${lines.join('\n')}\n\n` : '',
    ruleIds: playbookRules(rules).map((rule) => rule.id),
  };
}

/** The block, made now from the rule book. */
export function buildPlaybookCard(): string {
  return makeCard().block;
}

let kept: (Card & { day: string }) | null = null;

/**
 * The block for today. Off with the hints' switch; a failure gives no block rather than a failed
 * launch. The rules in it are noted against the conversation, so the evaluator can say of each
 * whether it helped (`evaluation-judge.ts`).
 */
export function playbookCardBlock(missionId: string, now: number = Date.now()): string {
  try {
    // Read on each launch: switching the hints off takes effect at once.
    if (!settingBool('TIMON_LESSON_HINTS_ENABLED')) return '';
    const day = new Date(now).toDateString();
    if (kept?.day !== day) kept = { day, ...makeCard() };
    if (kept.ruleIds.length > 0) recordRulesShown(missionId, kept.ruleIds, now);
    return kept.block;
  } catch (err) {
    console.warn(`[playbook-card] not made: ${(err as Error).message}`);
    return '';
  }
}
