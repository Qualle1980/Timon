/**
 * P13 S4 — the person's decision on a General plan (design 3.3). Person and owner only (2.3);
 * off → 404. Shadow logs what approval would create; `on` answers not executable until S6.
 */
import type { Router } from 'express';
import { apiError } from '../../api-error.js';
import { decideAsPerson, type DecideFailure } from '../../general-approve.js';
import { generalStore } from '../../db.js';
import { percentFor } from '../../general/progress.js';
import type { Evidence, Plan } from '../../general/types.js';
import { expectedPersonOk, personOf, queryPersonOk } from './routes.js';

/** Each code a literal, so the app's message catalog check sees it. */
function sendDecideFailure(res: import('express').Response, r: DecideFailure): void {
  const extra = r.detail === undefined ? {} : { detail: r.detail };
  switch (r.code) {
    case 'general_plan_not_found': res.status(r.status).json({ ...apiError('general_plan_not_found', r.message), ...extra }); return;
    case 'general_plan_changed': res.status(r.status).json({ ...apiError('general_plan_changed', r.message), ...extra }); return;
    case 'general_already_decided': res.status(r.status).json({ ...apiError('general_already_decided', r.message), ...extra }); return;
    case 'general_not_executable': res.status(r.status).json({ ...apiError('general_not_executable', r.message), ...extra }); return;
    case 'general_evidence_stale': res.status(r.status).json({ ...apiError('general_evidence_stale', r.message), ...extra }); return;
    case 'general_decision_invalid': res.status(r.status).json({ ...apiError('general_decision_invalid', r.message), ...extra }); return;
    case 'general_step_invalid': res.status(r.status).json({ ...apiError('general_step_invalid', r.message), ...extra }); return;
    case 'general_repo_agent_mismatch': res.status(r.status).json({ ...apiError('general_repo_agent_mismatch', r.message), ...extra }); return;
    case 'general_busy': res.status(r.status).json({ ...apiError('general_busy', r.message), ...extra }); return;
  }
}

/** Where an evidence record comes from, as the plan view labels it (Kap. 4, test 17d). */
function evidenceOrigin(e: Evidence): 'daemon_search' | 'daemon_check' | 'daemon_failed' | 'model' {
  const mode = e.payload && typeof e.payload === 'object' ? (e.payload as { mode?: unknown }).mode : undefined;
  if (e.recordedBy !== 'daemon') return 'model';
  if (mode === 'check') return 'daemon_check';
  if (mode === 'search_failed') return 'daemon_failed';
  return 'daemon_search';
}

function planSummary(plan: Plan) {
  const transitions = generalStore.listTransitions(plan.id);
  return {
    id: plan.id, goal: plan.goal, state: plan.state, version: plan.version, evidenceSetId: plan.evidenceSetId,
    percent: percentFor(generalStore.listProgress(plan.id), plan.version),
    blockedReason: plan.blockedReason, followsPlanId: plan.followsPlanId,
    updatedAt: transitions.length ? transitions[transitions.length - 1]!.at : null,
    steps: plan.steps.length,
  };
}

/** The person's own plan, or null (another person's plan reads as not there). */
function ownPlan(userId: string, planId: string): Plan | null {
  const instance = generalStore.getInstanceByOwner(userId);
  const plan = instance ? generalStore.getPlan(planId) : null;
  return plan && instance && plan.generalId === instance.id ? plan : null;
}

export function registerGeneralPlanRoutes(app: Router): void {
  app.get('/api/general/plans', (req, res) => {
    const userId = personOf(req, res);
    if (!userId) return;
    if (!queryPersonOk(req, userId, res)) return;
    const instance = generalStore.getInstanceByOwner(userId);
    res.json({ personId: userId, plans: instance ? generalStore.listPlans(instance.id, 100).map(planSummary) : [] });
  });

  app.get('/api/general/plans/:id', (req, res) => {
    const userId = personOf(req, res);
    if (!userId) return;
    if (!queryPersonOk(req, userId, res)) return;
    const plan = ownPlan(userId, String(req.params.id));
    if (!plan) { res.status(404).json(apiError('general_plan_not_found', 'no such plan of your General')); return; }
    const evidence: Evidence[] = [];
    for (let v = 1; v <= plan.version; v++) evidence.push(...generalStore.listEvidence(plan.id, v));
    res.json({
      personId: userId,
      plan: { ...planSummary(plan), scope: plan.scope, steps: plan.steps },
      transitions: generalStore.listTransitions(plan.id),
      evidence: evidence.map((e) => ({
        id: e.id, planVersion: e.planVersion, kind: e.kind, subject: e.subject, origin: evidenceOrigin(e),
        current: e.scopeDigest === plan.scopeDigest, headSha: e.headSha, payload: e.payload, createdAt: e.createdAt,
      })),
      shadowDecisions: generalStore.listShadowDecisions(plan.id),
      decision: generalStore.getDecision(plan.id, plan.version),
    });
  });

  app.post('/api/general/plans/:id/decide', async (req, res) => {
    const userId = personOf(req, res);
    if (!userId) return;
    // The page names the person its card was loaded for (p13s7codex3 H2); the decision itself does not carry it.
    const { expectedPersonId, ...decision } = (req.body ?? {}) as Record<string, unknown>;
    if (!expectedPersonOk(expectedPersonId, userId, res)) return;
    const r = await decideAsPerson(req, userId, String(req.params.id), decision);
    if (!r.ok) { sendDecideFailure(res, r); return; }
    res.json({ ...r, personId: userId });
  });
}
