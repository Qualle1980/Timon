/**
 * The two thinking steps of the end-of-workday run: the memory synthesis and dreaming. They run the same
 * passes as their night timers (`memory-synthesize.ts`, `dreaming.ts`), as 'background' calls: the
 * permission list `TIMON_BACKGROUND_MODEL_CALLS` and each job's own switch count here as they do at night.
 *
 * Every result carries a plain English reason in `detail`, built in one place so that the interface can map
 * the known sentences to its own texts (`app/src/lib/workday-end.ts`, REASONS). Several sentences are joined
 * with "; ". Change a sentence here and there together.
 */
import { isDreamEnabled, runDreamPassDetailed, type DreamOutcome, type DreamPhaseResult } from './dreaming.js';
import { runSynthesisPassDetailed, type SynthesisOutcome } from './memory-synthesize.js';
import { captureMainChats, type EveningCaptureResult } from './memory-capture.js';
import { settingBool } from './settings.js';

/** In the evening the calls follow each other closely: the 90 seconds of the night spread a night out. */
export const EVENING_SPACING_MS = 5_000;

export type EveningStepResult = {
  state: 'done' | 'skipped' | 'failed' | 'timeout';
  detail: string;
  done: number | null;
  total: number | null;
};

export type EveningHooks = {
  /** True once the run is cancelled or this step's time is used up; the pass ends before its next call. */
  stopped: () => boolean;
  /** How far the pass is: scopes asked of scopes to ask. */
  onProgress?: (done: number, total: number) => void;
  /** Tests shorten the pause between calls. */
  spacingMs?: number;
};

const calls = (n: number): string => `${n} call(s)`;
const noCounter = { done: null, total: null } as const;

/** Memory pass outcome as a step result. Pure. */
export function describeMemoryOutcome(o: SynthesisOutcome): EveningStepResult {
  if (o.busy) {
    return { state: 'skipped', detail: 'already running, started by its own timer', ...noCounter };
  }
  if (o.scopes === 0) return { state: 'skipped', detail: 'no new facts', ...noCounter };
  const toAsk = o.scopes - o.tooFew;
  if (o.calls === 0) {
    if (o.notAllowed > 0) {
      return { state: 'skipped', detail: 'not allowed (memory_synth is not in TIMON_BACKGROUND_MODEL_CALLS)', ...noCounter };
    }
    if (o.stoppedEarly) return { state: 'timeout', detail: 'time limit reached before the first call', ...noCounter };
    return { state: 'skipped', detail: 'too few new facts', ...noCounter };
  }
  const counter = { done: o.calls, total: toAsk };
  if (o.failed === o.calls) {
    return { state: 'failed', detail: `all ${calls(o.calls)} failed`, ...counter };
  }
  const parts: string[] = [];
  parts.push(o.proposals > 0
    ? `${o.proposals} proposal(s) for ${o.projects} project(s)`
    : `nothing to propose after ${calls(o.calls)}`);
  if (o.failed > 0) parts.push(`${o.failed} of ${calls(o.calls)} failed`);
  if (o.notAllowed > 0) parts.push('not allowed for the rest (memory_synth was withdrawn)');
  if (o.stoppedEarly) parts.push('time limit reached');
  return { state: o.stoppedEarly ? 'timeout' : 'done', detail: parts.join('; '), ...counter };
}

function improveParts(p: DreamPhaseResult): string[] {
  if (p.skipped === 'not_allowed') return ['improve: not allowed (dream_improve is not in TIMON_BACKGROUND_MODEL_CALLS)'];
  if (p.skipped === 'no_recent_work') return ['improve: no recent work'];
  if (p.calls === 0) return [];
  const out: string[] = [];
  if (p.failed === p.calls) out.push(`improve: all ${calls(p.calls)} failed`);
  else {
    out.push(p.proposals > 0
      ? `improve: ${p.proposals} proposal(s) for ${p.projects} project(s)`
      : `improve: nothing new after ${calls(p.calls)}`);
    if (p.failed > 0) out.push(`improve: ${p.failed} of ${calls(p.calls)} failed`);
  }
  if (p.basis === 'recent_work') out.push('improve: projects chosen by work of the last 7 days');
  return out;
}

function opportunityParts(p: DreamPhaseResult): string[] {
  if (p.skipped === 'not_allowed') return ['opportunity: not allowed (dream_opportunity is not in TIMON_BACKGROUND_MODEL_CALLS)'];
  if (p.skipped === 'objectives_missing') return ['opportunity: skipped, no objectives and no ideas to go on'];
  if (p.skipped === 'disabled') return ['opportunity: switched off (TIMON_DREAM_OPP_MAX is 0)'];
  if (p.calls === 0) return [];
  if (p.failed === p.calls) return ['opportunity: the call failed'];
  return [p.proposals > 0 ? `opportunity: ${p.proposals} proposal(s)` : 'opportunity: nothing new'];
}

/** Dream pass outcome as a step result. Pure. */
export function describeDreamOutcome(o: DreamOutcome): EveningStepResult {
  if (o.busy) return { state: 'skipped', detail: 'already running, started by its own timer', ...noCounter };
  const parts = [...improveParts(o.improve), ...opportunityParts(o.opportunity)];
  if (o.stoppedEarly) parts.push('time limit reached');
  const asked = o.improve.calls + o.opportunity.calls;
  const failed = o.improve.failed + o.opportunity.failed;
  const counter = o.improve.planned > 0 && o.improve.calls > 0
    ? { done: o.improve.calls, total: o.improve.planned }
    : noCounter;
  let state: EveningStepResult['state'];
  if (asked === 0) state = o.stoppedEarly ? 'timeout' : 'skipped';
  else if (failed === asked) state = 'failed';
  else state = o.stoppedEarly ? 'timeout' : 'done';
  // A pass that asked nothing and was cut short still needs a sentence.
  if (parts.length === 0) parts.push(o.stoppedEarly ? 'time limit reached' : 'nothing to think about');
  return { state, detail: parts.join('; '), ...counter };
}

/** What the capture of the General's chat says about itself; nothing when no chat had anything new. Pure. */
export function describeCapture(c: EveningCaptureResult): string[] {
  if (c.notAllowed) return ['facts: not allowed (fact_capture is not in TIMON_BACKGROUND_MODEL_CALLS)'];
  const parts: string[] = [];
  if (c.facts > 0) parts.push(`facts: ${c.facts} new fact(s) from ${c.captured} chat(s)`);
  else if (c.captured > 0) parts.push(`facts: nothing new in ${c.captured} chat(s)`);
  if (c.tooFew > 0) parts.push(`facts: too few new messages in ${c.tooFew} chat(s)`);
  if (c.failed > 0) parts.push(`facts: the call failed for ${c.failed} chat(s)`);
  return parts;
}

export async function runEveningMemory(hooks: EveningHooks): Promise<EveningStepResult> {
  // First the facts of the General's long chat: the synthesis below reads `learnings`.
  const captureParts = describeCapture(await captureMainChats({ stopped: hooks.stopped }));
  const withCapture = (r: EveningStepResult): EveningStepResult =>
    captureParts.length === 0 ? r : { ...r, detail: [...captureParts, r.detail].filter(Boolean).join('; ') };
  if (!settingBool('TIMON_MEMORY_SYNTH_ENABLED')) {
    return withCapture({ state: 'skipped', detail: 'switched off (TIMON_MEMORY_SYNTH_ENABLED)', ...noCounter });
  }
  const outcome = await runSynthesisPassDetailed('background', {
    stopped: hooks.stopped,
    spacingMs: hooks.spacingMs ?? EVENING_SPACING_MS,
    onProgress: (p) => {
      const total = p.scopes - p.tooFew;
      if (total > 0) hooks.onProgress?.(Math.min(p.calls + p.notAllowed, total), total);
    },
  });
  return withCapture(describeMemoryOutcome(outcome));
}

export async function runEveningDream(hooks: EveningHooks): Promise<EveningStepResult> {
  if (!settingBool('TIMON_DREAM_ENABLED') || !isDreamEnabled()) {
    return { state: 'skipped', detail: 'switched off (TIMON_DREAM_ENABLED or the Dreams switch)', ...noCounter };
  }
  const outcome = await runDreamPassDetailed({
    requestedBy: 'background',
    stopped: hooks.stopped,
    spacingMs: hooks.spacingMs ?? EVENING_SPACING_MS,
  });
  return describeDreamOutcome(outcome);
}
