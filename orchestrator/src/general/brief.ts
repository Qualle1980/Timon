/**
 * `planBrief` (design 11.1): the short spoken text of one stored plan version. A pure function
 * over the stored plan, no model call, so the device reads exactly what is stored. The app puts
 * "Version N:" in front, in the person's language; the words here are the plan's own (goal, step
 * titles, acceptance), joined only by numbers and punctuation.
 */
import type { Plan } from './types.js';

/** Target length of a brief; the full plan is in the app. */
export const BRIEF_MAX_WORDS = 120;

/** The first sentence of a text (acceptance lines can be long). */
function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const m = /^(.+?[.!?])(?:\s|$)/.exec(flat);
  return (m ? m[1]! : flat).replace(/[.!?]+$/, '');
}

const clean = (text: string): string => text.replace(/\s+/g, ' ').trim().replace(/[.!?:;]+$/, '');

export interface PlanBrief {
  readonly planId: string;
  readonly version: number;
  readonly spoken: string;
}

export function planBrief(plan: Plan): PlanBrief {
  const parts = [`${clean(plan.goal)}.`];
  plan.steps.forEach((s, i) => {
    const who = s.agentName ? ` (${s.agentName})` : '';
    parts.push(`${i + 1}) ${clean(s.title)}${who}: ${firstSentence(s.acceptance)}.`);
  });
  const words = parts.join(' ').split(' ').filter(Boolean);
  const spoken = words.length > BRIEF_MAX_WORDS ? `${words.slice(0, BRIEF_MAX_WORDS).join(' ')} …` : words.join(' ');
  return { planId: plan.id, version: plan.version, spoken };
}
