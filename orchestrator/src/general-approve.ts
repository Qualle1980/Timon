/**
 * P13 S4 — the person decides on a researched plan (design 3.3), shadow only.
 *
 * Only the signed-in owner decides. Before a decision counts, the gate runs again with the state
 * of now (branch HEAD, evidence age): a plan whose evidence went stale goes back to `draft`
 * (`general_evidence_stale`) and nothing is recorded. Each step becomes a task draft judged by the
 * same checks as `POST /api/tasks`, for the person's request (`validateTaskBody`): a plan creates
 * nothing the person could not create. In `shadow` the drafts are only logged ("would create");
 * executable approval (`on`) answers `general_not_executable` until S6 switches it on, before
 * anything is read or changed, and again when the mode changed while the gate read git.
 * A retried shadow decision (same idemKey) replays the stored one.
 */
import { realpathSync } from 'node:fs';
import type { Request } from 'express';
import { z } from 'zod';
import { generalStore } from './db.js';
import { shadowReplayOf, type DecideResult } from './general/store.js';
import { requestHasPermission } from './users/identity.js';
import { listAgents } from './agent.js';
import { generalMode } from './general-port.js';
import { runGate } from './general-evidence.js';
import { rememberPlanDecision } from './general-remember.js';
import { topoOrder } from './general/plan-graph.js';
import type { Plan, PlanStep } from './general/types.js';
import { parseTaskCreateBody } from './plugins-bundled/kanban/task-create-body.js';
import { validateTaskBody } from './plugins-bundled/kanban/routes.js';

/** S6 turns this on once the dispatcher hook and the reconciliation are merged (3.3 last paragraph). */
export const EXECUTABLE_APPROVAL = false;

export type TaskDraft = {
  readonly stepId: string;
  readonly agentName: string;
  readonly body: Record<string, unknown>;
};

export type DecideFailure = {
  ok: false;
  status: number;
  code: 'general_plan_not_found' | 'general_plan_changed' | 'general_already_decided' | 'general_not_executable'
    | 'general_evidence_stale' | 'general_decision_invalid' | 'general_step_invalid' | 'general_repo_agent_mismatch' | 'general_busy';
  message: string;
  detail?: unknown;
};
export type DecideOk = { ok: true; outcome: string; plan: { id: string; version: number; state: string }; wouldCreate?: readonly TaskDraft[]; result?: unknown };

function fail(status: number, code: DecideFailure['code'], message: string, detail?: unknown): DecideFailure {
  return { ok: false, status, code, message, ...(detail === undefined ? {} : { detail }) };
}

const decisionSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  version: z.number().int().positive(),
  evidenceSetId: z.string().min(1).max(200),
  idemKey: z.string().min(8).max(200),
  reason: z.string().max(1000).optional(),
}).strict();

const STEP_TYPE: Record<PlanStep['kind'], string> = { code: 'code', research: 'research', doc: 'doc', chore: 'chore' };

function canonical(path: string | null | undefined): string | null {
  if (!path) return null;
  try { return realpathSync.native(path); } catch { return null; }
}

/**
 * The agent that runs a step: for a step in a repo, an agent whose working directory is that
 * repo (by name, the General's own agent excluded); without a repo, the person's main agent.
 */
export function stepAgent(step: PlanStep, generalAgent: string | null): string | null {
  if (!step.repoPath) return generalAgent;
  const matches = listAgents()
    .filter((a) => a.name !== generalAgent && canonical(a.cwd) === step.repoPath)
    .map((a) => a.name)
    .sort();
  return matches[0] ?? null;
}

/** One task body per step in dependency order, each judged like `POST /api/tasks` for this request. */
export function buildTaskDrafts(req: Request, plan: Plan, generalAgent: string | null): TaskDraft[] | DecideFailure {
  // `POST /api/tasks` checks the right before the body (`rejectIfDenied`), outside `validateTaskBody`.
  if (!requestHasPermission(req, 'kanban:write')) {
    return fail(403, 'general_step_invalid', 'you may not create tasks (kanban:write), so this plan cannot be approved', {
      refusal: { code: 'forbidden', permission: 'kanban:write' },
    });
  }
  const byId = new Map(plan.steps.map((s) => [s.id, s]));
  const drafts: TaskDraft[] = [];
  for (const id of topoOrder(plan.steps)) {
    const step = byId.get(id)!;
    const agentName = stepAgent(step, generalAgent);
    if (!agentName) {
      return fail(409, 'general_repo_agent_mismatch', `no agent works in the folder of project ${step.repo} (step ${step.id})`, { stepId: step.id });
    }
    const raw: Record<string, unknown> = {
      title: step.title,
      agent_name: agentName,
      description: `${step.title}\n\nAcceptance: ${step.acceptance}\n\nGeneral plan ${plan.id}, version ${plan.version}, step ${step.id}.`,
      type: STEP_TYPE[step.kind],
      plan_group: plan.id,
      ...(step.kind === 'code' ? { pipeline: 'full' } : {}),
      ...(step.repo ? { project: step.repo } : {}),
      ...(step.targetBranch ? { base: step.targetBranch } : {}),
      ...(step.dependsOn.length ? { deps: step.dependsOn.map((d) => `step:${d}`) } : {}),
      ...(step.userOverride ? { backend_override: step.userOverride.backend, ...(step.userOverride.model ? { model_override: step.userOverride.model } : {}) } : {}),
    };
    const parsed = parseTaskCreateBody(raw);
    if (!parsed.ok) return fail(400, 'general_step_invalid', `step ${step.id}: ${parsed.error}`, { stepId: step.id });
    const checked = validateTaskBody(req, parsed.value);
    if (!checked.ok) return fail(checked.status, 'general_step_invalid', `step ${step.id}: ${String(checked.json.error ?? checked.json.code)}`, { stepId: step.id, refusal: checked.json });
    drafts.push({ stepId: step.id, agentName, body: raw });
  }
  return drafts;
}

/** `POST /api/general/plans/:id/decide` for the signed-in owner `userId`. */
export async function decideAsPerson(req: Request, userId: string, planId: string, rawBody: unknown): Promise<DecideOk | DecideFailure> {
  const instance = generalStore.getInstanceByOwner(userId);
  const plan = instance ? generalStore.getPlan(planId) : null;
  if (!instance || !plan || plan.generalId !== instance.id) return fail(404, 'general_plan_not_found', 'no such plan of your General');
  const parsed = decisionSchema.safeParse(rawBody);
  if (!parsed.success) return fail(400, 'general_decision_invalid', 'decision, version, evidenceSetId and idemKey are required');
  const request = parsed.data;
  const notExecutable = (m: string) => fail(409, 'general_not_executable',
    m === 'on' ? 'executable approval comes with a later update; switch to shadow to try plans' : 'the General is off');
  // Only shadow decides until S6: `on` is refused before the gate reads or changes anything.
  const mode = generalMode();
  if (mode !== 'shadow' && !EXECUTABLE_APPROVAL) return notExecutable(mode);

  // A lost answer: the same idemKey replays the stored shadow decision, whatever happened since.
  const earlier = generalStore.getShadowByIdem(plan.id, request.idemKey);
  if (earlier) return answer(shadowReplayOf(earlier, request), plan, mode, undefined);

  // Step 4 before anything is recorded: only for the card that is current and still open.
  const current = plan.state === 'researched' && request.version === plan.version && request.evidenceSetId === plan.evidenceSetId
    && generalStore.getDecision(plan.id, plan.version) === null;
  let wouldCreate: TaskDraft[] | undefined;
  if (current) {
    const gate = await runGate(plan);
    // The mode may have changed while git was read: nothing is changed or recorded under another mode.
    const modeNow = generalMode();
    if (modeNow !== mode) return notExecutable(modeNow);
    if (!gate.ok || gate.evidenceSetId !== plan.evidenceSetId) {
      const back = generalStore.transition({
        planId: plan.id, expectedVersion: plan.version, expectedState: 'researched', to: 'draft',
        actor: { kind: 'person', id: userId }, reason: 'evidence_stale', now: Date.now(),
      });
      if (back.kind === 'conflict') return fail(409, 'general_plan_changed', 'the plan changed in the meantime');
      return fail(409, 'general_evidence_stale', 'the research no longer holds; the General checks it again', gate.ok ? { changedEvidence: true } : gate);
    }
    if (request.decision === 'approve') {
      const drafts = buildTaskDrafts(req, plan, instance.agentName);
      if (!Array.isArray(drafts)) return drafts;
      wouldCreate = drafts;
    }
  }

  const r = generalStore.decide({
    planId: plan.id, request, decidedBy: userId, mode, executable: EXECUTABLE_APPROVAL, now: Date.now(),
    ...(wouldCreate ? { wouldCreate } : {}),
  });
  // The person's decision is kept in the vault at once (never fails the decision; a replay is not `recorded`).
  if (r.kind === 'recorded') rememberPlanDecision(r.plan, request.decision, r.outcome.kind === 'shadow_record', userId);
  return answer(r, plan, mode, wouldCreate);
}

/** The store's answer as the route's. A shadow replay carries the drafts stored with it. */
function answer(r: DecideResult<unknown>, plan: Plan, mode: string, wouldCreate: TaskDraft[] | undefined): DecideOk | DecideFailure {
  switch (r.kind) {
    case 'not_found': return fail(404, 'general_plan_not_found', 'no such plan of your General');
    case 'conflict': return fail(503, 'general_busy', 'the decision could not be stored just now; try again');
    case 'no_tasks_for_steps': return fail(409, 'general_not_executable', 'approval created no task for some steps', { stepIds: r.stepIds });
    case 'replay': {
      const stored = (r.result ?? null) as { wouldCreate?: unknown } | null;
      const drafts = stored && Array.isArray(stored.wouldCreate) ? { wouldCreate: stored.wouldCreate as TaskDraft[] } : {};
      return { ok: true, outcome: 'replay', plan: { id: plan.id, version: plan.version, state: plan.state }, result: r.result, ...drafts };
    }
    case 'recorded':
      return { ok: true, outcome: r.outcome.kind, plan: { id: r.plan.id, version: r.plan.version, state: r.plan.state }, ...(wouldCreate ? { wouldCreate } : {}) };
    case 'refused': {
      const o = r.outcome;
      if (o.kind === 'already_decided') return fail(409, 'general_already_decided', `this version was already decided: ${o.decision}`, { decision: o.decision });
      if (o.kind === 'not_executable') return fail(409, 'general_not_executable', mode === 'on' ? 'executable approval comes with a later update; switch to shadow to try plans' : 'the General is off');
      return fail(409, 'general_plan_changed', 'the plan changed; open its current version');
    }
  }
}
