/**
 * P13 S4 — the person's decision on a General plan (design 3.3). Person and owner only (2.3);
 * off → 404. Shadow logs what approval would create; `on` answers not executable until S6.
 */
import type { Router } from 'express';
import { apiError } from '../../api-error.js';
import { decideAsPerson, type DecideFailure } from '../../general-approve.js';
import { personOf } from './routes.js';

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

export function registerGeneralPlanRoutes(app: Router): void {
  app.post('/api/general/plans/:id/decide', async (req, res) => {
    const userId = personOf(req, res);
    if (!userId) return;
    const r = await decideAsPerson(req, userId, String(req.params.id), req.body);
    if (!r.ok) { sendDecideFailure(res, r); return; }
    res.json(r);
  });
}
