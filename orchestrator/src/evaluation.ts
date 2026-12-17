/**
 * The evaluator's store (plan: Timon-Build/reviews/PLAN-bewertungsinstanz-2026-12-14.md, §4.3, §4.7, §4.10).
 *
 * Every finished or failed job gets a score from figures the daemon recorded
 * (`evaluation-facts.ts` → `evaluation-rubric.ts`). The table only grows: a new
 * figure (a CI result, a late end) is a new revision, never an edit. Each row
 * carries the digest of the row before it, so a row changed afterwards breaks
 * the chain and the tile says so.
 *
 * A work plan of the General is scored the same way once it ended
 * (`evaluation-plan-facts.ts` → `evaluation-plan-rubric.ts`, subject `plan`).
 * A General mission that built through a `bauer` or `helfer` helper is scored as a `run`
 * (`evaluation-run-facts.ts` → `evaluation-run-rubric.ts`).
 *
 * A model adds its opinion on every job and every run (`evaluation-judge.ts`)
 * and looks once a day at the wordings that wait (`evaluation-lessons.ts`), only
 * while the person allows it.
 *
 * This file is the only one that writes `evaluations` (guarded by
 * `evaluation-write-guard.test.ts`). No route and no agent tool writes it. An
 * error here never changes a task: every entry point from the task chain and
 * the bus goes through a `...Safely` wrapper.
 */
import { createHash, randomUUID } from 'node:crypto';
import { bus, type BusEvent } from './bus.js';
import { bootStallMark } from './boot-stall-mark.js';
import { whenBootWorkAllowed } from './deferred-boot.js';
import { db, dbApi } from './db.js';
import { chainRootsOfIntegration, ciOfChain, recordIntegrationCi } from './evaluation-ci.js';
import { listFinishedChainRoots, readChainFacts } from './evaluation-facts.js';
import {
  hasRecordEvidence, hasRunRecordEvidence, isStepOfJob, JUDGE_MAX_AGE_MS, judgeJobs, judgeModelLabel, judgementOf, judgementOfRun,
  judgeRunning, judgeRuns, judgeUsage, jobsToJudge, runsToJudge, STEP_TYPES, wasAsked, wasRunAsked,
  type JudgeDeps, type StoredJudgement,
} from './evaluation-judge.js';
import { reviewWaitingLessons } from './evaluation-lessons.js';
import { listFinishedPlans, planOfChain, readPlanFacts } from './evaluation-plan-facts.js';
import { scorePlan, type PlanFacts } from './evaluation-plan-rubric.js';
import {
  drive, finishedMainMissions, listFinishedRuns, ranBuildingHelper, readRunFacts, readRunFactsSteps, type BaselineCache,
} from './evaluation-run-facts.js';
import { scoreRun, type RunFacts } from './evaluation-run-rubric.js';
import { scoreChain } from './evaluation-rubric.js';
import { agreementRate, recordVote, voteOf } from './evaluation-feedback.js';
import {
  RUBRIC_VERSION,
  scoreWord,
  type ChainFacts,
  type Dimension,
  type DimensionKey,
  type EvaluationDetail,
  type EvaluationFeedback,
  type EvaluationListItem,
  type EvaluationRole,
  type EvaluationSummary,
  type RoleScore,
  type SubjectKind,
} from './evaluation-types.js';
import { canRememberCorrection, rememberCorrection } from './lessons.js';
import { redactText } from './secrets/redact.js';
import { settingBool, settingStr } from './settings.js';
import { scanForSecrets } from './vault.js';
import { WORKDAY_END_TASK_SETTING } from './workday-end-types.js';

export type EvaluationTrigger = 'chain_end' | 'blocked' | 'ci' | 'sweep' | 'feedback' | 'judge';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Window of the tile's figures. */
export const SUMMARY_WINDOW_DAYS = 7;
/** Every figure is marked "trial" for this long after the first evaluation. */
const TRIAL_DAYS = 14;
/** The sweep looks this far back on boot, then a little past its last run. */
const FIRST_SWEEP_DAYS = 14;
const SWEEP_EVERY_MS = 10 * 60 * 1000;
const SWEEP_OVERLAP_MS = 60 * 60 * 1000;
const RECENT = 5;

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS evaluations (
  id TEXT PRIMARY KEY,
  subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  role TEXT NOT NULL,
  agent_name TEXT,
  backend TEXT,
  model TEXT,
  project TEXT,
  rubric_version INTEGER NOT NULL,
  score INTEGER,
  dimensions TEXT NOT NULL,
  facts TEXT NOT NULL,
  judged INTEGER NOT NULL DEFAULT 0,
  judge_model TEXT,
  judge_reason TEXT,
  trigger TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  owner_user_id TEXT,
  prev_digest TEXT,
  digest TEXT NOT NULL,
  UNIQUE (subject_kind, subject_id, role, revision)
);
CREATE INDEX IF NOT EXISTS idx_evaluations_subject ON evaluations(subject_kind, subject_id, role, revision);
CREATE INDEX IF NOT EXISTS idx_evaluations_created ON evaluations(created_at);`;

export function ensureEvaluationSchema(): void {
  db.exec(TABLE_SQL);
}

ensureEvaluationSchema();

export function evaluationEnabled(): boolean {
  return settingBool('TIMON_EVALUATION_ENABLED');
}

type EvaluationRow = {
  id: string;
  subject_kind: string;
  subject_id: string;
  revision: number;
  role: string;
  agent_name: string | null;
  backend: string | null;
  model: string | null;
  project: string | null;
  rubric_version: number;
  score: number | null;
  dimensions: string;
  facts: string;
  judged: number;
  judge_model: string | null;
  judge_reason: string | null;
  trigger: string;
  created_at: number;
  owner_user_id: string | null;
  prev_digest: string | null;
  digest: string;
};

/** Fields the digest covers, in a fixed order: everything but the digest itself. */
const DIGEST_FIELDS = [
  'id', 'subject_kind', 'subject_id', 'revision', 'role', 'agent_name', 'backend', 'model', 'project',
  'rubric_version', 'score', 'dimensions', 'facts', 'judged', 'judge_model', 'judge_reason', 'trigger',
  'created_at', 'owner_user_id',
] as const satisfies readonly (keyof EvaluationRow)[];

function digestOf(row: Omit<EvaluationRow, 'digest'>): string {
  const content = JSON.stringify(DIGEST_FIELDS.map((field) => row[field]));
  return createHash('sha256').update(`${row.prev_digest ?? ''}\n${content}`).digest('hex');
}

const selectLastDigest = db.prepare(`SELECT digest FROM evaluations ORDER BY rowid DESC LIMIT 1`);
const selectLatest = db.prepare(
  `SELECT * FROM evaluations WHERE subject_kind = ? AND subject_id = ? AND role = ?
    ORDER BY revision DESC LIMIT 1`,
);
const insertRow = db.prepare(
  `INSERT INTO evaluations (id, subject_kind, subject_id, revision, role, agent_name, backend, model, project,
     rubric_version, score, dimensions, facts, judged, judge_model, judge_reason, trigger, created_at,
     owner_user_id, prev_digest, digest)
   VALUES (@id, @subject_kind, @subject_id, @revision, @role, @agent_name, @backend, @model, @project,
     @rubric_version, @score, @dimensions, @facts, @judged, @judge_model, @judge_reason, @trigger, @created_at,
     @owner_user_id, @prev_digest, @digest)`,
);

/** What decides whether a new revision is due: the same figures write nothing. */
function signature(score: number | null, dimensions: string, facts: string, rubricVersion: number): string {
  return JSON.stringify([rubricVersion, score, dimensions, facts]);
}

type NewEvaluation = {
  kind: SubjectKind;
  id: string;
  role: EvaluationRole;
  agent: string | null;
  backend: string | null;
  model: string | null;
  project: string | null;
  score: number | null;
  dimensions: readonly Dimension[];
  facts: ChainFacts | PlanFacts | RunFacts;
  /** The model's opinion in this score, when there is one. */
  judged: StoredJudgement | null;
  ownerUserId: string | null;
};

function appendEvaluation(e: NewEvaluation, trigger: EvaluationTrigger, now: number): boolean {
  const factsJson = JSON.stringify(e.facts);
  const dimensionsJson = JSON.stringify(e.dimensions);
  const latest = selectLatest.get(e.kind, e.id, e.role) as EvaluationRow | undefined;
  if (latest && signature(latest.score, latest.dimensions, latest.facts, latest.rubric_version)
    === signature(e.score, dimensionsJson, factsJson, RUBRIC_VERSION)) {
    return false;
  }
  const last = selectLastDigest.get() as { digest: string } | undefined;
  const row: Omit<EvaluationRow, 'digest'> = {
    id: randomUUID(),
    subject_kind: e.kind,
    subject_id: e.id,
    revision: (latest?.revision ?? 0) + 1,
    role: e.role,
    agent_name: e.agent,
    backend: e.backend,
    model: e.model,
    project: e.project,
    rubric_version: RUBRIC_VERSION,
    score: e.score,
    dimensions: dimensionsJson,
    facts: factsJson,
    judged: e.judged ? 1 : 0,
    judge_model: e.judged?.model ?? null,
    judge_reason: e.judged?.reason ?? null,
    trigger,
    created_at: now,
    owner_user_id: e.ownerUserId,
    prev_digest: last?.digest ?? null,
  };
  insertRow.run({ ...row, digest: digestOf(row) });
  return true;
}

function ofChain(facts: ChainFacts, role: RoleScore, judged: StoredJudgement | null, ownerUserId: string | null): NewEvaluation {
  const builder = role.role === 'builder';
  return {
    kind: 'chain',
    id: facts.rootTaskId,
    role: role.role,
    agent: builder ? facts.agent : facts.reviewerAgent,
    backend: builder ? facts.backend : null,
    model: builder ? facts.model : null,
    project: facts.project,
    score: role.score,
    dimensions: role.dimensions,
    facts,
    judged: builder ? judged : null,
    ownerUserId,
  };
}

/**
 * Scores one chain and appends a revision per role whose figures changed.
 * A chain still waiting for a decision, or cancelled by a person, is not the
 * agent's result: it is left alone. Returns how many rows were written.
 */
export function evaluateChain(rootTaskId: string, trigger: EvaluationTrigger, now: number = Date.now()): number {
  const facts = readChainFacts(rootTaskId, { ciOf: ciOfChain, now });
  if (!facts) return 0;
  if (facts.outcome === 'waiting' || facts.outcome === 'cancelled') return 0;
  const owner = dbApi.getTask(rootTaskId)?.owner_user_id ?? null;
  const judged = judgementOf(facts);
  let written = 0;
  db.transaction(() => {
    for (const role of scoreChain(facts, judged?.judgement ?? null)) {
      if (appendEvaluation(ofChain(facts, role, judged, owner), trigger, now)) written += 1;
    }
  })();
  return written;
}

/** Current score of a job's builder, the figure a plan's orders are averaged from. */
function builderScoreOf(rootTaskId: string): number | null {
  return (selectLatest.get('chain', rootTaskId, 'builder') as EvaluationRow | undefined)?.score ?? null;
}

/**
 * Scores the General on one ended work plan. A plan still running, one a
 * person wrote, or one whose packages were all struck (a cancelled plan, like a
 * cancelled job) is left alone. Returns how many rows were written.
 */
export function evaluatePlan(planId: string, trigger: EvaluationTrigger, now: number = Date.now()): number {
  const facts = readPlanFacts(planId, { chainScoreOf: builderScoreOf, now });
  if (!facts || facts.endedAt === null || facts.stepsTotal === 0) return 0;
  const { score, dimensions } = scorePlan(facts);
  const written = db.transaction(() => appendEvaluation({
    kind: 'plan',
    id: facts.planId,
    role: 'general',
    agent: facts.agent,
    backend: null,
    model: null,
    project: facts.project,
    score,
    dimensions,
    facts,
    judged: null,
    ownerUserId: facts.ownerUserId,
  }, trigger, now))();
  return written ? 1 : 0;
}

/**
 * Scores the General on one ended helper run. A mission still running, one
 * without a building helper, or one that is not the main agent's conversation
 * is left alone. Returns how many rows were written.
 */
export function evaluateRun(missionId: string, trigger: EvaluationTrigger, now: number = Date.now()): number {
  return drive(evaluateRunSteps(missionId, trigger, now));
}

/** `evaluateRun` as steps (see `readRunFactsSteps`); `cache` is the sweep's baseline cache. */
function* evaluateRunSteps(
  missionId: string, trigger: EvaluationTrigger, now: number, cache?: BaselineCache,
): Generator<void, number> {
  const facts = yield* readRunFactsSteps(missionId, { now, baselineCache: cache });
  if (!facts || facts.endedAt === null) return 0;
  const judged = judgementOfRun(facts);
  const { score, dimensions } = scoreRun(facts, judged?.judgement ?? null);
  const written = db.transaction(() => appendEvaluation({
    kind: 'run',
    id: facts.missionId,
    role: 'general',
    agent: facts.agent,
    backend: null,
    model: null,
    project: facts.project,
    score,
    dimensions,
    facts,
    judged,
    ownerUserId: facts.ownerUserId,
  }, trigger, now))();
  return written ? 1 : 0;
}

function rootOf(taskId: string): string {
  return dbApi.getTask(taskId)?.verification_root_id ?? taskId;
}

/** The task chain's and the bus's entry: off unless enabled, and never throws. */
export function evaluateChainSafely(taskId: string, trigger: EvaluationTrigger): void {
  try {
    if (!evaluationEnabled()) return;
    evaluateChain(rootOf(taskId), trigger);
  } catch (err) {
    console.error(`[evaluation] could not evaluate the job of task ${taskId}: ${(err as Error).message}`);
  }
}

/** What a sweep did besides writing: how many units failed (and were logged), and whether it reached its end. */
export type SweepOutcome = { written: number; failed: number; complete: boolean };

/**
 * The sweep as steps: it yields after every unit of work (one job, one plan, one mission, one earlier
 * mission read for a baseline), so a caller can hand the event loop a turn in between. A unit that
 * throws is logged and counted; the sweep goes on with the next one.
 */
function* sweepSteps(sinceMs: number, now: number, outcome: SweepOutcome): Generator<void, void> {
  outcome.written += withdrawStepOpinions(now);
  yield;
  for (const root of listFinishedChainRoots(sinceMs)) {
    try {
      outcome.written += evaluateChain(root, 'sweep', now);
    } catch (err) {
      outcome.failed += 1;
      console.error(`[evaluation] sweep could not evaluate job ${root}: ${(err as Error).message}`);
    }
    yield;
  }
  // After the jobs: a plan's score holds the scores of its jobs.
  for (const plan of listFinishedPlans(sinceMs, now)) {
    try {
      outcome.written += evaluatePlan(plan, 'sweep', now);
    } catch (err) {
      outcome.failed += 1;
      console.error(`[evaluation] sweep could not evaluate plan ${plan}: ${(err as Error).message}`);
    }
    yield;
  }
  // A mission read for one run's baseline is not read again for the next run of this sweep.
  const cache: BaselineCache = new Map();
  for (const mission of finishedMainMissions(sinceMs)) {
    try {
      if (ranBuildingHelper(mission)) {
        yield;
        outcome.written += yield* evaluateRunSteps(mission.id, 'sweep', now, cache);
      }
    } catch (err) {
      outcome.failed += 1;
      console.error(`[evaluation] sweep could not evaluate run ${mission.id}: ${(err as Error).message}`);
    }
    yield;
  }
}

/** Catches up every job, then every plan, then every run, that ended since `sinceMs`; the events are only the fast path. */
export function sweepEvaluations(sinceMs: number, now: number = Date.now()): number {
  const outcome: SweepOutcome = { written: 0, failed: 0, complete: false };
  drive(sweepSteps(sinceMs, now, outcome));
  return outcome.written;
}

/** Longest stretch a sweep works before it gives the event loop a turn. */
const SWEEP_SLICE_MS = 15;

const turnOfTheLoop = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

/**
 * The same sweep, but it hands the event loop a turn whenever a slice of work took longer than
 * `SWEEP_SLICE_MS`, so requests are answered meanwhile. `stopped` ends it early (`complete` false).
 * Two of them never overlap: a second call while one runs does nothing and reports `complete` false.
 */
let sweepRunning = false;
export async function sweepEvaluationsYielding(
  sinceMs: number,
  now: number = Date.now(),
  opts: { stopped?: () => boolean; markStall?: boolean } = {},
): Promise<SweepOutcome> {
  const outcome: SweepOutcome = { written: 0, failed: 0, complete: false };
  if (sweepRunning) return outcome;
  sweepRunning = true;
  try {
    const steps = sweepSteps(sinceMs, now, outcome);
    let sliceStart = performance.now();
    if (opts.markStall) bootStallMark('evaluation:sweep');
    for (;;) {
      if (opts.stopped?.()) return outcome;
      const step = steps.next();
      if (step.done) break;
      if (performance.now() - sliceStart >= SWEEP_SLICE_MS) {
        if (opts.markStall) bootStallMark(null);
        await turnOfTheLoop();
        if (opts.markStall) bootStallMark('evaluation:sweep');
        sliceStart = performance.now();
      }
    }
    outcome.complete = true;
    return outcome;
  } finally {
    if (opts.markStall) bootStallMark(null);
    sweepRunning = false;
  }
}

const SWEEP_STATE_SQL = `
CREATE TABLE IF NOT EXISTS evaluation_sweep_state (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);`;
db.exec(SWEEP_STATE_SQL);

const selectSweepState = db.prepare(`SELECT value FROM evaluation_sweep_state WHERE key = ?`);
const upsertSweepState = db.prepare(
  `INSERT INTO evaluation_sweep_state (key, value) VALUES (?, ?)
   ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
);

/**
 * The start time of the last sweep that ran to its end without a failed unit, or null when none is
 * recorded or the rules changed since (a new rubric version scores the last days again).
 */
export function lastCompletedSweep(): number | null {
  const at = (selectSweepState.get('completed_at') as { value: number } | undefined)?.value;
  const rubric = (selectSweepState.get('rubric_version') as { value: number } | undefined)?.value;
  return at !== undefined && rubric === RUBRIC_VERSION ? at : null;
}

function recordCompletedSweep(at: number): void {
  db.transaction(() => {
    upsertSweepState.run('completed_at', at);
    upsertSweepState.run('rubric_version', RUBRIC_VERSION);
  })();
}

/**
 * Where a sweep begins: a little before the last one that finished (kept in memory, else from the
 * record that survives a restart), at most two weeks back; two weeks back when nothing was recorded.
 */
export function sweepStart(now: number, lastInMemory: number | null = null): number {
  const floor = now - FIRST_SWEEP_DAYS * DAY_MS;
  const last = lastInMemory ?? lastCompletedSweep();
  return last === null ? floor : Math.max(floor, last - SWEEP_OVERLAP_MS);
}

const selectStepOpinions = db.prepare(
  `SELECT e.subject_id AS id FROM evaluations e
     INNER JOIN tasks t ON t.id = e.subject_id
    WHERE e.subject_kind = 'chain' AND e.role = 'builder' AND e.judged = 1
      AND t.type IN (${STEP_TYPES.map((type) => `'${type}'`).join(', ')})
      AND e.revision = (SELECT MAX(revision) FROM evaluations
                         WHERE subject_kind = e.subject_kind AND subject_id = e.subject_id AND role = e.role)`,
);

/**
 * A merge, doc or review task was once asked about as a job of its own, and its record held no
 * evidence: the model said "failure". `judgementOf` no longer counts such an opinion, so scoring
 * these jobs again appends a revision without it (the rows stay, the chain stays intact), then the
 * plans that hold them. Whatever the age of the job, and whether or not a model may be asked now.
 * Idempotent: once the current revision carries no opinion, the query finds nothing.
 */
export function withdrawStepOpinions(now: number = Date.now()): number {
  const roots = (selectStepOpinions.all() as { id: string }[]).map((row) => row.id);
  if (roots.length === 0) return 0;
  let written = 0;
  const plans = new Set<string>();
  for (const root of roots) {
    try {
      written += evaluateChain(root, 'sweep', now);
      const plan = planOfChain(root);
      if (plan) plans.add(plan);
    } catch (err) {
      console.error(`[evaluation] could not score job ${root} again without its opinion: ${(err as Error).message}`);
    }
  }
  for (const plan of plans) {
    try {
      written += evaluatePlan(plan, 'sweep', now);
    } catch (err) {
      console.error(`[evaluation] could not score plan ${plan} again: ${(err as Error).message}`);
    }
  }
  return written;
}

/** Scores these jobs again, then the plans that hold them. */
function rescore(roots: readonly string[], trigger: EvaluationTrigger): void {
  const plans = new Set<string>();
  for (const root of roots) {
    evaluateChain(root, trigger);
    const plan = planOfChain(root);
    if (plan) plans.add(plan);
  }
  for (const plan of plans) evaluatePlan(plan, trigger);
}

function onIntegrationChanged(integrationId: string): void {
  if (recordIntegrationCi(integrationId)) rescore(chainRootsOfIntegration(integrationId), 'ci');
}

/** The finished jobs of the last days the model has not looked at in their present state. */
function judgeCandidates(now: number): ChainFacts[] {
  return listFinishedChainRoots(now - JUDGE_MAX_AGE_MS)
    // A merge, doc or review task is a step of a job, whose own root is listed as well.
    .filter((root) => !isStepOfJob({ taskType: dbApi.getTask(root)?.type ?? null }))
    .map((root) => readChainFacts(root, { ciOf: ciOfChain, now }))
    .filter((f): f is ChainFacts => f !== null && f.outcome !== 'waiting' && f.outcome !== 'cancelled' && !wasAsked(f, now));
}

/** The finished General runs of the last days the model has not looked at yet. */
function judgeRunCandidates(now: number): RunFacts[] {
  return listFinishedRuns(now - JUDGE_MAX_AGE_MS, now)
    .map((id) => readRunFacts(id, { now }))
    .filter((f): f is RunFacts => f !== null && f.endedAt !== null && !wasRunAsked(f, now));
}

/**
 * How many jobs and runs the next pass would ask about, as it would pick them (same selection as
 * `judgeFinishedJobs`; a subject with no evidence is withheld and does not wait). Nothing is asked.
 */
function openJudgements(now: number): number {
  const jobs = jobsToJudge(judgeCandidates(now), now).filter((f) => hasRecordEvidence(f.rootTaskId)).length;
  const runs = runsToJudge(judgeRunCandidates(now), now).filter((f) => hasRunRecordEvidence(f.missionId)).length;
  return jobs + runs;
}

/** What `judgeFinishedJobs` takes besides the judge's own dependencies. */
export type PassDeps = Partial<JudgeDeps> & {
  /** Told about the runs' own counter (the jobs' one is `onProgress`). */
  onRunProgress?: (done: number, total: number) => void;
};

/**
 * Asks the model about the last days' jobs and runs, when it may, and scores
 * those again. Returns how many now carry an opinion. `onProgress` counts the
 * jobs and `onRunProgress` the runs; neither reports an empty queue.
 */
export async function judgeFinishedJobs(deps: PassDeps = {}): Promise<number> {
  const { onRunProgress, ...judgeDeps } = deps;
  const now = deps.now?.() ?? Date.now();
  const { today, cap } = judgeUsage(now);
  if (today >= cap) return 0;
  const judged = await judgeJobs(judgeCandidates(now), judgeDeps);
  rescore(judged, 'judge');
  if (deps.stopped?.()) return judged.length;
  const { today: afterJobs, cap: stillCap } = judgeUsage(deps.now?.() ?? Date.now());
  if (afterJobs >= stillCap) return judged.length;
  // Runs share the day's cap; their progress goes to its own counter, not into the jobs'.
  const { onProgress: _jobsProgress, ...runDeps } = judgeDeps;
  const judgedRuns = await judgeRuns(judgeRunCandidates(deps.now?.() ?? Date.now()), { ...runDeps, onProgress: onRunProgress });
  for (const missionId of judgedRuns) evaluateRun(missionId, 'judge');
  return judged.length + judgedRuns.length;
}

const selectLastBuilder = db.prepare(
  `SELECT agent_name AS agent FROM evaluations WHERE subject_kind = 'chain' AND role = 'builder' AND agent_name IS NOT NULL
    ORDER BY rowid DESC LIMIT 1`,
);

/** The model's part of a sweep, counted together: jobs, runs and waiting wordings, as far as each total is known. */
export type ModelPassResult = { judged: number; lessons: number; done: number; total: number };

/**
 * The model's part of a sweep: the finished jobs and runs, then what they left waiting for the rule book.
 * `onProgress` gets one running count over all three (the total grows as each part learns its own).
 */
export async function askTheModel(deps: Partial<JudgeDeps> = {}): Promise<ModelPassResult> {
  const parts = { jobs: [0, 0], runs: [0, 0], lessons: [0, 0] } as Record<'jobs' | 'runs' | 'lessons', [number, number]>;
  const tally = (): { done: number; total: number } => ({
    done: parts.jobs[0] + parts.runs[0] + parts.lessons[0],
    total: parts.jobs[1] + parts.runs[1] + parts.lessons[1],
  });
  const report = (part: keyof typeof parts) => (done: number, total: number): void => {
    parts[part] = [done, total];
    const sum = tally();
    if (sum.total > 0) deps.onProgress?.(sum.done, sum.total);
  };
  const judged = await judgeFinishedJobs({ ...deps, onProgress: report('jobs'), onRunProgress: report('runs') });
  // A cancel or a time limit during the jobs ends the pass: the day's one look at the rules waits.
  if (deps.stopped?.()) return { judged, lessons: 0, ...tally() };
  // The question is about no job: it runs under the agent last scored, whose settings are known to load.
  const agent = (selectLastBuilder.get() as { agent: string } | undefined)?.agent;
  const lessons = agent ? await reviewWaitingLessons(agent, { ...deps, onProgress: report('lessons') }) : 0;
  return { judged, lessons, ...tally() };
}

/**
 * Follows blocks and CI readings, and sweeps on start and every ten minutes.
 * The switch is read on each event, so turning it on needs no restart.
 */
export function watchEvaluations(opts: { ask?: () => Promise<unknown> } = {}): () => void {
  const ask = opts.ask ?? askTheModel;
  let lastSweep: number | null = null;
  let failedSweeps = 0;
  let closed = false;
  let firstSweep = true;
  const sweep = async (): Promise<void> => {
    try {
      if (closed || !evaluationEnabled()) return;
      const now = Date.now();
      const outcome = await sweepEvaluationsYielding(sweepStart(now, lastSweep), now, {
        stopped: () => closed,
        markStall: firstSweep,
      });
      if (!outcome.complete) return;
      firstSweep = false;
      // A sweep with a failed unit leaves the record where it was, so a restart looks at that unit again;
      // in memory it is tried again a few times, then let go (the record keeps it for the restart).
      failedSweeps = outcome.failed === 0 ? 0 : failedSweeps + 1;
      if (outcome.failed === 0 || failedSweeps >= 3) lastSweep = now;
      if (outcome.failed === 0) recordCompletedSweep(now);
      // With the end-of-workday run set up, the model is asked there and only there; the figures above go on.
      if (settingStr(WORKDAY_END_TASK_SETTING).trim().length > 0) return;
      ask().catch((err: unknown) => {
        console.error(`[evaluation] the model's opinions failed: ${(err as Error).message}`);
      });
    } catch (err) {
      console.error(`[evaluation] sweep failed: ${(err as Error).message}`);
    }
  };
  const onEvent = (ev: BusEvent): void => {
    if (ev.kind === 'task_blocked') {
      evaluateChainSafely(ev.taskId, 'blocked');
      return;
    }
    if (ev.kind === 'integration_changed' && (ev.changed.includes('checks') || ev.changed.includes('state'))) {
      try {
        if (evaluationEnabled()) onIntegrationChanged(ev.integrationId);
      } catch (err) {
        console.error(`[evaluation] could not take the CI reading of ${ev.integrationId}: ${(err as Error).message}`);
      }
    }
  };
  bus.on('event', onEvent);
  // After the first view is up (or its deferral ends) and the boot settled: the first sweep reads up to
  // two weeks of jobs, and its stretch is named in the stall log. Until then no sweep runs at all.
  let first: ReturnType<typeof setTimeout> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const stopWait = whenBootWorkAllowed(() => {
    if (closed) return;
    first = setTimeout(() => { void sweep(); }, 30_000);
    first.unref?.();
    timer = setInterval(() => { void sweep(); }, SWEEP_EVERY_MS);
    timer.unref?.();
  });
  return () => {
    closed = true;
    stopWait();
    bus.off('event', onEvent);
    if (first) clearTimeout(first);
    if (timer) clearInterval(timer);
  };
}

/* ---- reading ---- */

const selectAllInOrder = db.prepare(`SELECT * FROM evaluations ORDER BY rowid ASC`);

/** True when every row's digest matches its content and the row before it. */
export function verifyEvaluationChain(): boolean {
  let prev: string | null = null;
  for (const row of selectAllInOrder.iterate() as IterableIterator<EvaluationRow>) {
    if ((row.prev_digest ?? null) !== prev) return false;
    const { digest, ...rest } = row;
    if (digestOf(rest) !== digest) return false;
    prev = digest;
  }
  return true;
}

/** The current revision of every subject and role the viewer may see. */
const selectCurrent = db.prepare(
  `SELECT e.* FROM evaluations e
     INNER JOIN (
       SELECT subject_kind, subject_id, role, MAX(revision) AS revision
         FROM evaluations GROUP BY subject_kind, subject_id, role
     ) m ON m.subject_kind = e.subject_kind AND m.subject_id = e.subject_id
        AND m.role = e.role AND m.revision = e.revision
    WHERE e.owner_user_id IS NULL OR e.owner_user_id = ?`,
);
const selectFirstAt = db.prepare(`SELECT MIN(created_at) AS at FROM evaluations`);

export type Current<F = ChainFacts | PlanFacts | RunFacts> = { row: EvaluationRow; facts: F; dimensions: Dimension[]; endedAt: number };

function parseCurrent(row: EvaluationRow): Current | null {
  try {
    const facts = JSON.parse(row.facts) as ChainFacts | PlanFacts | RunFacts;
    const dimensions = JSON.parse(row.dimensions) as Dimension[];
    return { row, facts, dimensions, endedAt: facts.endedAt ?? row.created_at };
  } catch {
    return null;
  }
}

export function currentRows(viewerId: string): Current[] {
  return (selectCurrent.all(viewerId) as EvaluationRow[])
    .map(parseCurrent)
    .filter((c): c is Current => c !== null);
}

export function isBuilder(c: Current): c is Current<ChainFacts> {
  return c.row.subject_kind === 'chain' && c.row.role === 'builder';
}

export function averageOf(rows: readonly Current[]): number | null {
  const scores = rows.map((c) => c.row.score).filter((score): score is number => score !== null);
  return scores.length === 0 ? null : Math.round(scores.reduce((sum, score) => sum + score, 0) / scores.length);
}

function biggestOf(dimensions: Dimension[]): DimensionKey | null {
  let key: DimensionKey | null = null;
  let lost = 0;
  for (const d of dimensions) {
    if (d.score !== null && d.lost > lost) {
      lost = d.lost;
      key = d.key;
    }
  }
  return key;
}

function itemOf(c: Current): EvaluationListItem {
  const biggest = biggestOf(c.dimensions);
  return {
    subjectKind: c.row.subject_kind as SubjectKind,
    subjectId: c.row.subject_id,
    revision: c.row.revision,
    role: c.row.role as EvaluationRole,
    title: c.facts.title,
    agentName: c.row.agent_name,
    project: c.row.project,
    score: c.row.score,
    word: scoreWord(c.row.score),
    biggestDeduction: biggest,
    deductionDetail: biggest ? c.dimensions.find((d) => d.key === biggest)?.detail ?? null : null,
    createdAt: c.row.created_at,
  };
}

export function hadRework(f: ChainFacts): boolean {
  return f.reviewRounds > 1 || f.failedRuns - f.quotaDeaths > 0;
}

/** True in the first days after the first evaluation. */
export function evaluationTrial(now: number): boolean {
  const firstAt = (selectFirstAt.get() as { at: number | null }).at;
  return firstAt !== null && now - firstAt < TRIAL_DAYS * DAY_MS;
}

function judgementsOf(now: number): EvaluationSummary['judgements'] {
  const usage = judgeUsage(now);
  return {
    ...usage,
    running: judgeRunning(),
    open: usage.allowed && usage.cap > 0 ? openJudgements(now) : 0,
    model: judgeModelLabel(),
  };
}

/** The tile's figures over the last days, for one person. */
export function evaluationSummary(viewerId: string, now: number = Date.now()): EvaluationSummary {
  const since = now - SUMMARY_WINDOW_DAYS * DAY_MS;
  const ended = currentRows(viewerId)
    .filter((c) => c.endedAt >= since)
    .sort((a, b) => b.endedAt - a.endedAt);
  const builders = ended.filter(isBuilder);
  const plans = ended.filter((c) => c.row.subject_kind === 'plan');
  const runs = ended.filter((c) => c.row.subject_kind === 'run');
  const withCi = builders.filter((c) => c.facts.ci?.first != null);
  return {
    enabled: evaluationEnabled(),
    trial: evaluationTrial(now),
    windowDays: SUMMARY_WINDOW_DAYS,
    averageScore: averageOf(builders),
    evaluated: builders.length,
    withoutRework: { count: builders.filter((c) => !hadRework(c.facts)).length, of: builders.length },
    ciFirstGreen: { count: withCi.filter((c) => c.facts.ci?.first === 'success').length, of: withCi.length },
    personCorrections: builders.reduce((sum, c) => sum + c.facts.personCorrections, 0),
    agreementRate: agreementRate(viewerId, since),
    recent: builders.slice(0, RECENT).map(itemOf),
    plans: { averageScore: averageOf(plans), evaluated: plans.length, recent: plans.slice(0, RECENT).map(itemOf) },
    runs: { averageScore: averageOf(runs), evaluated: runs.length, recent: runs.slice(0, RECENT).map(itemOf) },
    judgements: judgementsOf(now),
    chainIntact: verifyEvaluationChain(),
  };
}

/** The current evaluations, newest end first. */
export function listEvaluations(viewerId: string, limit = 50): EvaluationListItem[] {
  return currentRows(viewerId)
    .sort((a, b) => b.endedAt - a.endedAt)
    .slice(0, Math.max(1, Math.min(200, limit)))
    .map(itemOf);
}

/**
 * One evaluation the viewer may see. `kind` selects the subject when the role
 * alone is ambiguous (`general` covers both plans and runs).
 */
export function getEvaluation(
  viewerId: string,
  subjectId: string,
  role: EvaluationRole = 'builder',
  kind: SubjectKind = role === 'general' ? 'plan' : 'chain',
): EvaluationDetail | null {
  const row = selectLatest.get(kind, subjectId, role) as EvaluationRow | undefined;
  if (!row) return null;
  if (row.owner_user_id !== null && row.owner_user_id !== viewerId) return null;
  const c = parseCurrent(row);
  if (!c) return null;
  return {
    item: itemOf(c),
    dimensions: c.dimensions,
    facts: c.facts,
    judged: row.judged === 1,
    judgeReason: row.judge_reason,
    ...(kind === 'chain' ? { feedback: voteOf(subjectId, viewerId) } : {}),
  };
}

export type FeedbackInput = Pick<EvaluationFeedback, 'vote' | 'reasonCode'> & { note: string | null; remember: boolean };
export type FeedbackOutcome =
  | { ok: true; detail: EvaluationDetail }
  | { ok: false; why: 'not_found' | 'secret_note' | 'cannot_remember' };

/**
 * The person's vote on a job's evaluation, and its note as a rule when they ask for one. All or
 * nothing: a refused note or rule leaves the earlier vote as it was. A vote that changes the
 * figures is a new revision, like a late CI result; the rows already written stay.
 */
export function giveFeedback(viewerId: string, subjectId: string, input: FeedbackInput, now: number = Date.now()): FeedbackOutcome {
  if (!getEvaluation(viewerId, subjectId)) return { ok: false, why: 'not_found' };
  if (input.note !== null && scanForSecrets(input.note).length > 0) return { ok: false, why: 'secret_note' };
  const note = input.note === null ? null : redactText(input.note).replace(/\s+/g, ' ').trim() || null;
  if (input.remember && (note === null || !canRememberCorrection(subjectId))) return { ok: false, why: 'cannot_remember' };
  const stored = db.transaction((): boolean => {
    if (input.remember && !rememberCorrection(subjectId, note!, now)) return false;
    recordVote(subjectId, viewerId, { vote: input.vote, reasonCode: input.reasonCode, note, remembered: input.remember, at: now });
    return true;
  })();
  if (!stored) return { ok: false, why: 'cannot_remember' };
  evaluateChainSafely(subjectId, 'feedback');
  return { ok: true, detail: getEvaluation(viewerId, subjectId)! };
}
